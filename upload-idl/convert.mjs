// Converts a Shank IDL to a Codama root node, the format the Solana Explorer
// needs to decode a Shank program's instructions. IDLs of any other origin
// (Anchor) are returned unchanged: the Explorer reads those natively.
//
// Overrides correct what a Shank IDL cannot say about the wire format. Shank
// numbers an instruction by its position in the enum and gives it one fixed
// argument list, so a program that dispatches on another byte, or whose
// payload depends on a tag (self-CPI events), needs its instruction replaced
// by one variant per shape. Overrides are data: partial Codama instruction
// nodes laid over the converted instruction.

import { defaultVisitor, rootNodeFromAnchorWithoutDefaultVisitor, typeNodeFromAnchorV00 } from '@codama/nodes-from-anchor';
import {
    bottomUpTransformerVisitor,
    bytesTypeNode,
    bytesValueNode,
    camelCase,
    constantValueNode,
    createFromRoot,
    getValidationItemsVisitor,
    visit,
    zeroableOptionTypeNode,
} from 'codama';

const PLACEHOLDER_PREFIX = 'idlToCodamaFixedSizeOption';

function isFixedSizeOption(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && 'fixedSizeOption' in value;
}

/**
 * Every type name the IDL declares or refers to, as Codama will spell it. A
 * placeholder must not share a name with one of these, or the link to the
 * real type would be replaced along with the placeholder's.
 */
function collectTypeNames(value, names = new Set()) {
    if (Array.isArray(value)) {
        value.forEach((item) => collectTypeNames(item, names));
    } else if (typeof value === 'object' && value !== null) {
        for (const [key, item] of Object.entries(value)) {
            if ((key === 'defined' || key === 'name') && typeof item === 'string') names.add(camelCase(item));
            collectTypeNames(item, names);
        }
    }
    return names;
}

function placeholderName(placeholders, reserved) {
    for (let index = placeholders.length; ; index++) {
        const name = `${PLACEHOLDER_PREFIX}${index}`;
        if (!reserved.has(camelCase(name))) {
            reserved.add(camelCase(name));
            return name;
        }
    }
}

/**
 * Shank's `fixedSizeOption` (an option encoded as a sentinel value instead of
 * a prefix) is unknown to the Anchor converter. Swap each one for a link to a
 * placeholder type and remember what it stood for; inner types are handled
 * first so a nested option is registered before the one that contains it.
 */
function extractFixedSizeOptions(value, placeholders, reserved) {
    if (Array.isArray(value)) return value.map((item) => extractFixedSizeOptions(item, placeholders, reserved));
    if (typeof value !== 'object' || value === null) return value;
    if (isFixedSizeOption(value)) {
        const { inner, sentinel } = value.fixedSizeOption;
        if (!Array.isArray(sentinel) || !sentinel.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
            throw new Error(`fixedSizeOption has an invalid sentinel: ${JSON.stringify(sentinel)}`);
        }
        const resolvedInner = extractFixedSizeOptions(inner, placeholders, reserved);
        const name = placeholderName(placeholders, reserved);
        placeholders.push({ name, inner: resolvedInner, sentinel });
        return { defined: name };
    }
    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, extractFixedSizeOptions(item, placeholders, reserved)]),
    );
}

function zeroValueNode(sentinel) {
    // All zeroes is Codama's default zero value.
    if (sentinel.every((byte) => byte === 0)) return undefined;
    const hex = sentinel.map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return constantValueNode(bytesTypeNode(), bytesValueNode('base16', hex));
}

function restoreFixedSizeOptions(root, placeholders) {
    if (placeholders.length === 0) return root;
    const resolved = new Map();
    const transformer = () =>
        bottomUpTransformerVisitor([
            {
                select: '[definedTypeLinkNode]',
                transform: (node) => resolved.get(node.name) ?? node,
            },
        ]);
    for (const { name, inner, sentinel } of placeholders) {
        const item = visit(typeNodeFromAnchorV00(inner), transformer());
        resolved.set(camelCase(name), zeroableOptionTypeNode(item, zeroValueNode(sentinel)));
    }
    return visit(root, transformer());
}

function shankToCodama(idl) {
    const placeholders = [];
    const normalised = extractFixedSizeOptions(
        {
            ...idl,
            // Shank leaves out sections that would be empty.
            accounts: idl.accounts ?? [],
            errors: idl.errors ?? [],
            instructions: (idl.instructions ?? []).map((instruction) => ({
                ...instruction,
                accounts: instruction.accounts ?? [],
                args: instruction.args ?? [],
            })),
            types: idl.types ?? [],
        },
        placeholders,
        collectTypeNames(idl),
    );
    const bare = rootNodeFromAnchorWithoutDefaultVisitor(normalised);
    // The default visitor computes account sizes, so it must see real types.
    const root = visit(restoreFixedSizeOptions(bare, placeholders), defaultVisitor());
    return JSON.parse(createFromRoot(root).getJson());
}

const OVERRIDE_SECTIONS = ['instructions'];

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validationErrors(content) {
    return visit(content, getValidationItemsVisitor())
        .filter((item) => item.level === 'error')
        .map((item) => item.message);
}

/** A field discriminator only identifies an instruction through its argument's default value. */
function assertFieldDiscriminators(instruction) {
    for (const discriminator of instruction.discriminators ?? []) {
        if (discriminator.kind !== 'fieldDiscriminatorNode') continue;
        const argument = (instruction.arguments ?? []).find((a) => a.name === discriminator.name);
        if (!argument) {
            throw new Error(`instruction "${instruction.name}" has the discriminator "${discriminator.name}" but no argument of that name`);
        }
        if (argument.defaultValue === undefined) {
            throw new Error(`instruction "${instruction.name}": the discriminator "${discriminator.name}" needs an argument with a default value`);
        }
    }
}

/**
 * Replaces each overridden instruction, where it stands, by its variants.
 * A variant starts from the converted instruction (accounts, docs) and
 * overrides the properties it gives.
 */
function applyOverrides(content, overrides) {
    if (!isPlainObject(overrides)) throw new Error('overrides must be a JSON object');
    for (const section of Object.keys(overrides)) {
        if (!OVERRIDE_SECTIONS.includes(section)) {
            throw new Error(`unknown overrides section "${section}" (supported: ${OVERRIDE_SECTIONS.join(', ')})`);
        }
    }
    const byName = overrides.instructions ?? {};
    if (!isPlainObject(byName)) throw new Error('overrides: "instructions" must be a JSON object');
    const overridden = Object.keys(byName);
    if (overridden.length === 0) return { content, overridden };

    const instructions = content.program.instructions ?? [];
    const existing = instructions.map((instruction) => instruction.name);
    const variantsOf = new Map();
    for (const [name, variants] of Object.entries(byName)) {
        if (!existing.includes(name)) {
            throw new Error(`overrides: the IDL has no instruction named "${name}" (it has: ${existing.join(', ')})`);
        }
        if (!Array.isArray(variants) || variants.length === 0) {
            throw new Error(`overrides: "${name}" must list at least one variant`);
        }
        const original = instructions.find((instruction) => instruction.name === name);
        variantsOf.set(
            name,
            variants.map((variant, index) => {
                const label = `variant ${index + 1} of "${name}"`;
                if (!isPlainObject(variant)) throw new Error(`overrides: ${label} must be a JSON object`);
                if ('kind' in variant && variant.kind !== original.kind) {
                    throw new Error(`overrides: ${label} cannot change the node kind`);
                }
                const merged = { ...original, ...structuredClone(variant) };
                if (typeof merged.name !== 'string' || merged.name === '') {
                    throw new Error(`overrides: ${label} needs a name`);
                }
                return merged;
            }),
        );
    }

    const replaced = instructions.flatMap((instruction) => variantsOf.get(instruction.name) ?? [instruction]);
    const seen = new Set();
    for (const { name } of replaced) {
        if (seen.has(name)) throw new Error(`overrides: more than one instruction named "${name}"`);
        seen.add(name);
    }
    const result = { ...content, program: { ...content.program, instructions: replaced } };

    // Whatever Codama rejects in the result and accepted before is the overrides' doing.
    const variants = [...variantsOf.values()].flat();
    const variantNames = variants.map((variant) => variant.name).join(', ');
    let errors;
    try {
        variants.forEach(assertFieldDiscriminators);
        const before = new Set(validationErrors(content));
        errors = validationErrors(result).filter((message) => !before.has(message));
    } catch (error) {
        throw new Error(`overrides: ${variantNames}: not a valid Codama instruction (${error.message ?? error})`);
    }
    if (errors.length > 0) throw new Error(`overrides: ${variantNames}: ${errors.join('; ')}`);
    return { content: result, overridden };
}

/**
 * @param {object} idl Parsed IDL.
 * @param {{ programId?: string, overrides?: object }} [options] Program id
 *   the IDL must describe; overrides for a Shank IDL (see the file header).
 * @returns {{ format: 'codama' | 'anchor', address: string, content: object, overridden: string[] }}
 */
export function convertIdl(idl, { programId, overrides } = {}) {
    const address = idl?.metadata?.address ?? idl?.address;
    if (typeof address !== 'string' || address === '') {
        throw new Error('the IDL has no program address (metadata.address or address)');
    }
    if (programId !== undefined && programId !== address) {
        throw new Error(`the IDL describes program ${address}, expected ${programId}`);
    }
    if (idl.metadata?.origin !== 'shank') {
        if (overrides !== undefined) {
            throw new Error('overrides apply only to a Shank IDL: an Anchor IDL is uploaded as it is');
        }
        return { format: 'anchor', address, content: idl, overridden: [] };
    }
    const converted = shankToCodama(idl);
    if (converted.program?.publicKey !== address) {
        throw new Error(`the converted IDL has program ${converted.program?.publicKey}, expected ${address}`);
    }
    if (overrides === undefined) return { format: 'codama', address, content: converted, overridden: [] };
    const { content, overridden } = applyOverrides(converted, overrides);
    return { format: 'codama', address, content, overridden };
}
