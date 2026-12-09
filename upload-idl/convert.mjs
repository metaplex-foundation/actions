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
//
// Shank also never gives an account a discriminator, and cannot describe
// data laid out after a vector. Account overrides name the field that tags
// each account and the fields to append (see applyAccountOverrides).

import { isDeepStrictEqual } from 'node:util';

import { getNodeCodec, getValueNodeVisitor } from '@codama/dynamic-codecs';
import { defaultVisitor, rootNodeFromAnchorWithoutDefaultVisitor, typeNodeFromAnchorV00 } from '@codama/nodes-from-anchor';
import {
    bottomUpTransformerVisitor,
    bytesTypeNode,
    bytesValueNode,
    camelCase,
    constantValueNode,
    createFromRoot,
    getRecordLinkablesVisitor,
    getValidationItemsVisitor,
    LinkableDictionary,
    NodeStack,
    REGISTERED_VALUE_NODE_KINDS,
    setFixedAccountSizesVisitor,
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

const OVERRIDE_SECTIONS = ['instructions', 'accounts'];
const ACCOUNT_OVERRIDE_KEYS = ['discriminator', 'appendFields'];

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
function applyInstructionOverrides(content, byName) {
    if (!isPlainObject(byName)) throw new Error('overrides: "instructions" must be a JSON object');
    const overridden = Object.keys(byName);
    if (overridden.length === 0) return { content, overridden, variants: [] };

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
    const variants = [...variantsOf.values()].flat();
    variants.forEach(assertFieldDiscriminators);
    return { content: { ...content, program: { ...content.program, instructions: replaced } }, overridden, variants };
}

function isValueNode(value) {
    return isPlainObject(value) && REGISTERED_VALUE_NODE_KINDS.includes(value.kind);
}

/**
 * Codama's validation does not look inside a field's default value, and an
 * unknown or ill-typed one only fails when a parser evaluates the
 * discriminator. Encode each discriminator value with its field's codec, the
 * way the parser does, and decode it back: a value that does not encode
 * (unknown variant, out of range) or does not survive the round trip
 * (a string or a missing number in a number field) is rejected.
 */
function assertDiscriminatorsEncode(root, accountNames) {
    const linkables = new LinkableDictionary();
    visit(root, getRecordLinkablesVisitor(linkables));
    const program = root.program;
    for (const name of accountNames) {
        const account = program.accounts.find((a) => a.name === name);
        for (const discriminator of account.discriminators ?? []) {
            if (discriminator.kind !== 'fieldDiscriminatorNode') continue;
            const field = account.data.fields.find((f) => f.name === discriminator.name);
            const path = [root, program, account, account.data, field];
            let reason;
            try {
                const value = visit(field.defaultValue, getValueNodeVisitor(linkables, { stack: new NodeStack(path) }));
                const codec = getNodeCodec(path);
                const decoded = codec.decode(codec.encode(value));
                if (!isDeepStrictEqual(decoded, value)) reason = 'it does not encode as that type';
            } catch (error) {
                reason = String(error.message ?? error);
            }
            if (reason !== undefined) {
                throw new Error(`overrides: account "${name}": the discriminator value does not fit the field "${field.name}" (${reason})`);
            }
        }
    }
}

/**
 * Corrects accounts a Shank IDL cannot describe. Shank never gives an account
 * a discriminator, though most Shank programs tag their accounts with a key
 * byte; and it cannot describe data a program lays out after a vector.
 *
 * - `discriminator` ({ field, value, offset? }): the account is identified by
 *   `field` holding `value` (a Codama value node), as Codama's
 *   setAccountDiscriminatorFromFieldVisitor does it.
 * - `appendFields`: Codama struct fields added after the account's last field.
 */
function applyAccountOverrides(content, byName) {
    if (!isPlainObject(byName)) throw new Error('overrides: "accounts" must be a JSON object');
    const overridden = Object.keys(byName);
    if (overridden.length === 0) return { content, overridden };

    const accounts = content.program.accounts ?? [];
    const existing = accounts.map((account) => account.name);
    for (const [name, override] of Object.entries(byName)) {
        const label = `account "${name}"`;
        if (!existing.includes(name)) {
            throw new Error(`overrides: the IDL has no account named "${name}" (it has: ${existing.join(', ')})`);
        }
        if (!isPlainObject(override)) throw new Error(`overrides: ${label} must be a JSON object`);
        const keys = Object.keys(override);
        const unknown = keys.filter((key) => !ACCOUNT_OVERRIDE_KEYS.includes(key));
        if (unknown.length > 0) {
            throw new Error(`overrides: ${label} has unknown properties ${unknown.join(', ')} (supported: ${ACCOUNT_OVERRIDE_KEYS.join(', ')})`);
        }
        if (keys.length === 0) throw new Error(`overrides: ${label} overrides nothing`);
    }

    let fixedSizeChanged = false;
    const updated = accounts.map((original) => {
        const override = byName[original.name];
        if (override === undefined) return original;
        const label = `account "${original.name}"`;
        let account = structuredClone(original);
        if (account.data?.kind !== 'structTypeNode') {
            throw new Error(`overrides: ${label} has no struct data to change`);
        }

        if (override.appendFields !== undefined) {
            const fields = override.appendFields;
            if (!Array.isArray(fields) || fields.length === 0) {
                throw new Error(`overrides: ${label}: "appendFields" must list at least one field`);
            }
            for (const field of fields) {
                if (!isPlainObject(field) || field.kind !== 'structFieldTypeNode' || typeof field.name !== 'string') {
                    throw new Error(`overrides: ${label}: every appended field must be a structFieldTypeNode with a name`);
                }
                if (account.data.fields.some((existingField) => existingField.name === field.name)) {
                    throw new Error(`overrides: ${label} already has a field named "${field.name}"`);
                }
            }
            account.data = { ...account.data, fields: [...account.data.fields, ...structuredClone(fields)] };
            // A fixed size no longer holds: it is computed again below.
            if (account.size !== undefined) {
                delete account.size;
                fixedSizeChanged = true;
            }
        }

        if (override.discriminator !== undefined) {
            const { field, value, offset, ...rest } = override.discriminator ?? {};
            if (!isPlainObject(override.discriminator) || Object.keys(rest).length > 0) {
                throw new Error(`overrides: ${label}: "discriminator" must be { field, value, offset? }`);
            }
            if (typeof field !== 'string' || field === '') {
                throw new Error(`overrides: ${label}: the discriminator needs a field`);
            }
            if (!isValueNode(value)) {
                throw new Error(`overrides: ${label}: the discriminator value must be a Codama value node`);
            }
            if (offset !== undefined && !(Number.isInteger(offset) && offset >= 0)) {
                throw new Error(`overrides: ${label}: the discriminator offset must be a non-negative integer`);
            }
            const index = account.data.fields.findIndex((f) => f.name === field);
            if (index < 0) throw new Error(`overrides: ${label} has no field named "${field}"`);
            if ((account.discriminators ?? []).length > 0) {
                throw new Error(`overrides: ${label} already has a discriminator`);
            }
            account.data.fields[index] = {
                ...account.data.fields[index],
                defaultValue: structuredClone(value),
                defaultValueStrategy: 'omitted',
            };
            account.discriminators = [
                { kind: 'fieldDiscriminatorNode', name: field, offset: offset ?? 0 },
            ];
        }
        return account;
    });

    let result = { ...content, program: { ...content.program, accounts: updated } };
    if (fixedSizeChanged) result = visit(result, setFixedAccountSizesVisitor());
    return { content: result, overridden };
}

function applyOverrides(content, overrides) {
    if (!isPlainObject(overrides)) throw new Error('overrides must be a JSON object');
    for (const section of Object.keys(overrides)) {
        if (!OVERRIDE_SECTIONS.includes(section)) {
            throw new Error(`unknown overrides section "${section}" (supported: ${OVERRIDE_SECTIONS.join(', ')})`);
        }
    }
    const byInstruction = applyInstructionOverrides(content, overrides.instructions ?? {});
    const byAccount = applyAccountOverrides(byInstruction.content, overrides.accounts ?? {});
    const result = byAccount.content;
    if (result === content) return { content, overridden: [], overriddenAccounts: [] };

    // Whatever Codama rejects in the result and accepted before is the overrides' doing.
    const subjects = [
        ...byInstruction.variants.map((variant) => variant.name),
        ...byAccount.overridden.map((name) => `account ${name}`),
    ].join(', ');
    let errors;
    try {
        const before = new Set(validationErrors(content));
        errors = validationErrors(result).filter((message) => !before.has(message));
    } catch (error) {
        throw new Error(`overrides: ${subjects}: not valid Codama (${error.message ?? error})`);
    }
    if (errors.length > 0) throw new Error(`overrides: ${subjects}: ${errors.join('; ')}`);
    const withDiscriminator = byAccount.overridden.filter((name) => overrides.accounts[name].discriminator !== undefined);
    assertDiscriminatorsEncode(result, withDiscriminator);
    return { content: result, overridden: byInstruction.overridden, overriddenAccounts: byAccount.overridden };
}

/**
 * @param {object} idl Parsed IDL.
 * @param {{ programId?: string, overrides?: object }} [options] Program id
 *   the IDL must describe; overrides for a Shank IDL (see the file header).
 * @returns {{ format: 'codama' | 'anchor', address: string, content: object, overridden: string[], overriddenAccounts: string[] }}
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
        return { format: 'anchor', address, content: idl, overridden: [], overriddenAccounts: [] };
    }
    const converted = shankToCodama(idl);
    if (converted.program?.publicKey !== address) {
        throw new Error(`the converted IDL has program ${converted.program?.publicKey}, expected ${address}`);
    }
    if (overrides === undefined) return { format: 'codama', address, content: converted, overridden: [], overriddenAccounts: [] };
    const { content, overridden, overriddenAccounts } = applyOverrides(converted, overrides);
    return { format: 'codama', address, content, overridden, overriddenAccounts };
}
