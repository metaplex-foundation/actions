import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseInstruction } from '@codama/dynamic-parsers';

import { convertIdl } from './convert.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = (name) => join(here, 'fixtures', name);
const fixture = (name) => JSON.parse(readFileSync(fixturePath(name), 'utf8'));
const field = (struct, name) => struct.fields.find((f) => f.name === name).type;

test('a Shank IDL without accounts, types or errors becomes a Codama root node', () => {
    const { format, address, content } = convertIdl(fixture('shank-minimal.json'));
    assert.equal(format, 'codama');
    assert.equal(address, 'mnoopTCrg4p8ry25e4bcWA9XZjbNjMTfgYVGGEdRsf3');
    assert.equal(content.kind, 'rootNode');
    assert.equal(content.standard, 'codama');
    assert.equal(content.program.publicKey, 'mnoopTCrg4p8ry25e4bcWA9XZjbNjMTfgYVGGEdRsf3');
    assert.equal(content.program.origin, 'shank');
    // Codama 1.11 leaves empty sections out of the tree.
    assert.equal(content.program.accounts, undefined);
    assert.equal(content.program.instructions.length, 1);
});

test('Shank instructions keep their u8 discriminant', () => {
    const { content } = convertIdl(fixture('shank-fixed-size-option.json'));
    const [instruction] = content.program.instructions;
    const discriminator = instruction.arguments.find((a) => a.name === 'discriminator');
    assert.equal(discriminator.type.format, 'u8');
    assert.equal(discriminator.defaultValue.number, 3);
});

test('fixedSizeOption with a zero sentinel becomes a zeroable option without a zero value', () => {
    const { content } = convertIdl(fixture('shank-fixed-size-option.json'));
    const record = content.program.accounts.find((a) => a.name === 'record');
    assert.deepEqual(field(record.data, 'delegate'), {
        kind: 'zeroableOptionTypeNode',
        item: { kind: 'publicKeyTypeNode' },
    });
    const [instruction] = content.program.instructions;
    const delegate = instruction.arguments.find((a) => a.name === 'delegate');
    assert.equal(delegate.type.kind, 'zeroableOptionTypeNode');
    assert.equal(delegate.type.item.kind, 'publicKeyTypeNode');
});

test('fixedSizeOption with a non-zero sentinel carries the sentinel as its zero value', () => {
    const { content } = convertIdl(fixture('shank-fixed-size-option.json'));
    const record = content.program.accounts.find((a) => a.name === 'record');
    const expiry = field(record.data, 'expiry');
    assert.equal(expiry.kind, 'zeroableOptionTypeNode');
    assert.deepEqual(expiry.item, { kind: 'numberTypeNode', format: 'u64', endian: 'le' });
    assert.deepEqual(expiry.zeroValue, {
        kind: 'constantValueNode',
        type: { kind: 'bytesTypeNode' },
        value: { kind: 'bytesValueNode', encoding: 'base16', data: 'ffffffffffffffff' },
    });
});

test('fixedSizeOption nested in another type is converted too', () => {
    const { content } = convertIdl(fixture('shank-fixed-size-option.json'));
    const record = content.program.accounts.find((a) => a.name === 'record');
    const history = field(record.data, 'history');
    assert.equal(history.kind, 'arrayTypeNode');
    assert.equal(history.item.kind, 'zeroableOptionTypeNode');
    assert.equal(history.item.item.format, 'u16');
});

test('no placeholder survives the conversion', () => {
    const { content } = convertIdl(fixture('shank-fixed-size-option.json'));
    const json = JSON.stringify(content);
    assert.doesNotMatch(json, /fixedSizeOption/i);
    assert.doesNotMatch(json, /definedTypeLinkNode/);
});

test('a user type named like a placeholder keeps its own definition', () => {
    const idl = fixture('shank-fixed-size-option.json');
    // The name the first fixedSizeOption placeholder used to get.
    idl.types = [
        {
            name: 'IdlToCodamaFixedSizeOption0',
            type: { kind: 'struct', fields: [{ name: 'flag', type: 'bool' }] },
        },
    ];
    idl.accounts[0].type.fields.push({ name: 'settings', type: { defined: 'IdlToCodamaFixedSizeOption0' } });
    const { content } = convertIdl(idl);
    const record = content.program.accounts.find((a) => a.name === 'record');
    assert.deepEqual(field(record.data, 'settings'), {
        kind: 'definedTypeLinkNode',
        name: 'idlToCodamaFixedSizeOption0',
    });
    assert.equal(field(record.data, 'delegate').kind, 'zeroableOptionTypeNode');
    assert.equal(field(record.data, 'expiry').kind, 'zeroableOptionTypeNode');
    assert.ok(content.program.definedTypes.some((t) => t.name === 'idlToCodamaFixedSizeOption0'));
});

test('the input IDL is not modified', () => {
    const idl = fixture('shank-fixed-size-option.json');
    const before = JSON.stringify(idl);
    convertIdl(idl);
    assert.equal(JSON.stringify(idl), before);
});

test('an Anchor IDL is passed through unchanged', () => {
    const idl = fixture('anchor-legacy.json');
    const { format, address, content } = convertIdl(idl);
    assert.equal(format, 'anchor');
    assert.equal(address, 'MPL4o4wMzndgh8T1NVDxELQCj5UQfYTYEkabX3wNKtb');
    assert.deepEqual(content, idl);
});

test('a modern Anchor IDL reports its top-level address', () => {
    const idl = { address: 'mgrfTeJh5VgHt67LQQVZ7U2gPY88En94QMWz64cV2AY', metadata: { spec: '0.1.0' }, instructions: [] };
    const { format, address } = convertIdl(idl);
    assert.equal(format, 'anchor');
    assert.equal(address, 'mgrfTeJh5VgHt67LQQVZ7U2gPY88En94QMWz64cV2AY');
});

test('a program id that differs from the IDL address is rejected', () => {
    assert.throws(
        () => convertIdl(fixture('shank-minimal.json'), { programId: 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d' }),
        /mnoopTCrg4p8ry25e4bcWA9XZjbNjMTfgYVGGEdRsf3.*CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d/s,
    );
});

test('an IDL without a program address is rejected', () => {
    const idl = fixture('shank-minimal.json');
    delete idl.metadata.address;
    assert.throws(() => convertIdl(idl), /no program address/);
});

test('the CLI writes the converted IDL and prints its format', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'upload-idl-')), 'idl.json');
    const stdout = execFileSync(
        process.execPath,
        [join(here, 'to-codama.mjs'), '--idl', fixturePath('shank-minimal.json'), '--program-id', 'mnoopTCrg4p8ry25e4bcWA9XZjbNjMTfgYVGGEdRsf3', '--out', out],
        { encoding: 'utf8' },
    );
    assert.match(stdout, /^format=codama$/m);
    assert.match(stdout, /^zlib_bytes=\d+$/m);
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).kind, 'rootNode');
});

test('the CLI fails with a workflow error annotation on a mismatch', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'upload-idl-')), 'idl.json');
    const result = spawnSync(
        process.execPath,
        [join(here, 'to-codama.mjs'), '--idl', fixturePath('shank-minimal.json'), '--program-id', 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d', '--out', out],
        { encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /^::error::/m);
});

// Overrides: wire facts a Shank IDL cannot express (a fixed discriminator
// that differs from the enum position, a payload chosen by a tag byte).

const overrides = () => fixture('shank-events.overrides.json');
const names = (content) => content.program.instructions.map((i) => i.name);

test('an override replaces an instruction with its variants, in place', () => {
    const { content, overridden } = convertIdl(fixture('shank-events.json'), { overrides: overrides() });
    assert.deepEqual(names(content), ['swap', 'emitSwapEvent', 'emitFlowEvent']);
    assert.deepEqual(overridden, ['emitEvent']);
});

test('a variant keeps what it does not override', () => {
    const { content } = convertIdl(fixture('shank-events.json'), { overrides: overrides() });
    const variant = content.program.instructions.find((i) => i.name === 'emitFlowEvent');
    assert.equal(variant.kind, 'instructionNode');
    assert.deepEqual(variant.accounts.map((a) => [a.name, a.isSigner, a.docs]), [['pool', true, ['The pool PDA, signing the self-CPI']]]);
    assert.equal(variant.arguments.find((a) => a.name === 'discriminator').defaultValue.number, 255);
    assert.deepEqual(variant.arguments.find((a) => a.name === 'event').type, { kind: 'definedTypeLinkNode', name: 'flowEvent' });
});

test('instructions without an override are not changed', () => {
    const plain = convertIdl(fixture('shank-events.json')).content;
    const { content } = convertIdl(fixture('shank-events.json'), { overrides: overrides() });
    assert.deepEqual(content.program.instructions[0], plain.program.instructions[0]);
    assert.deepEqual(content.program.definedTypes, plain.program.definedTypes);
    assert.deepEqual(convertIdl(fixture('shank-events.json')).overridden, []);
});

test("an overridden IDL decodes a self-CPI event the way the Explorer's parser does", () => {
    const { content } = convertIdl(fixture('shank-events.json'), { overrides: overrides() });
    const parse = (bytes) =>
        parseInstruction(content, {
            programAddress: 'mnoopTCrg4p8ry25e4bcWA9XZjbNjMTfgYVGGEdRsf3',
            accounts: [{ address: '11111111111111111111111111111111', role: 2 }],
            data: Uint8Array.from(bytes),
        });
    const swap = parse([255, 1, 7, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(swap.path.at(-1).name, 'emitSwapEvent');
    assert.deepEqual(swap.data.event, { eventType: 1, amount: 7n });
    const flow = parse([255, 2, 1]);
    assert.equal(flow.path.at(-1).name, 'emitFlowEvent');
    assert.deepEqual(flow.data.event, { eventType: 2, deposited: true });
    // A tag no variant claims, and the Shank enum position, stay unknown.
    assert.equal(parse([255, 9, 0]), undefined);
    assert.equal(parse([1]), undefined);
    // Without the override the event is what every explorer showed: unknown.
    assert.equal(parseInstruction(convertIdl(fixture('shank-events.json')).content, {
        programAddress: 'mnoopTCrg4p8ry25e4bcWA9XZjbNjMTfgYVGGEdRsf3',
        accounts: [],
        data: Uint8Array.from([255, 1, 7, 0, 0, 0, 0, 0, 0, 0]),
    }), undefined);
});

test('an override for an instruction the IDL does not have is rejected', () => {
    const bad = { instructions: { emitEvnt: overrides().instructions.emitEvent } };
    assert.throws(() => convertIdl(fixture('shank-events.json'), { overrides: bad }), /no instruction named "emitEvnt".*swap, emitEvent/s);
});

test('an unknown overrides section is rejected', () => {
    assert.throws(() => convertIdl(fixture('shank-events.json'), { overrides: { accounts: {} } }), /unknown overrides section "accounts"/);
});

test('overrides that are not an object of variant lists are rejected', () => {
    const idl = () => fixture('shank-events.json');
    assert.throws(() => convertIdl(idl(), { overrides: [] }), /overrides must be a JSON object/);
    assert.throws(() => convertIdl(idl(), { overrides: { instructions: [] } }), /"instructions" must be a JSON object/);
    assert.throws(() => convertIdl(idl(), { overrides: { instructions: { emitEvent: [] } } }), /"emitEvent" must list at least one variant/);
    assert.throws(() => convertIdl(idl(), { overrides: { instructions: { emitEvent: {} } } }), /"emitEvent" must list at least one variant/);
    assert.throws(() => convertIdl(idl(), { overrides: { instructions: { emitEvent: ['x'] } } }), /variant 1 of "emitEvent" must be a JSON object/);
});

test('a variant cannot turn the instruction into another kind of node', () => {
    const bad = overrides();
    bad.instructions.emitEvent[0].kind = 'accountNode';
    assert.throws(() => convertIdl(fixture('shank-events.json'), { overrides: bad }), /variant 1 of "emitEvent" cannot change the node kind/);
});

test('two instructions with the same name after the overrides are rejected', () => {
    const clash = overrides();
    clash.instructions.emitEvent[1].name = 'emitSwapEvent';
    assert.throws(() => convertIdl(fixture('shank-events.json'), { overrides: clash }), /more than one instruction named "emitSwapEvent"/);
    const taken = overrides();
    taken.instructions.emitEvent[0].name = 'swap';
    assert.throws(() => convertIdl(fixture('shank-events.json'), { overrides: taken }), /more than one instruction named "swap"/);
});

test('a variant that links to a type the IDL does not define is rejected', () => {
    const bad = overrides();
    bad.instructions.emitEvent[0].arguments[1].type.name = 'tradeEvent';
    assert.throws(() => convertIdl(fixture('shank-events.json'), { overrides: bad }), /emitSwapEvent.*missing defined type named "tradeEvent"/s);
});

test('a field discriminator must name an argument with a default value', () => {
    const missing = overrides();
    missing.instructions.emitEvent[0].discriminators[0].name = 'tag';
    assert.throws(() => convertIdl(fixture('shank-events.json'), { overrides: missing }), /emitSwapEvent.*discriminator "tag".*no argument/s);
    const open = overrides();
    delete open.instructions.emitEvent[0].arguments[0].defaultValue;
    assert.throws(() => convertIdl(fixture('shank-events.json'), { overrides: open }), /emitSwapEvent.*discriminator "discriminator".*default value/s);
});

test('a variant that is not a well-formed instruction is rejected', () => {
    const bad = overrides();
    bad.instructions.emitEvent[0].arguments = [{ kind: 'instructionArgumentNode', name: 'event' }];
    bad.instructions.emitEvent[0].discriminators = [];
    assert.throws(() => convertIdl(fixture('shank-events.json'), { overrides: bad }), /emitSwapEvent/);
});

test('overrides for an Anchor IDL are rejected', () => {
    assert.throws(
        () => convertIdl(fixture('anchor-legacy.json'), { overrides: overrides() }),
        /overrides apply only to a Shank IDL/,
    );
});

test('the overrides are not modified', () => {
    const input = overrides();
    const before = JSON.stringify(input);
    convertIdl(fixture('shank-events.json'), { overrides: input });
    assert.equal(JSON.stringify(input), before);
});

test('the CLI applies an overrides file and reports it', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'upload-idl-')), 'idl.json');
    const stdout = execFileSync(
        process.execPath,
        [join(here, 'to-codama.mjs'), '--idl', fixturePath('shank-events.json'), '--overrides', fixturePath('shank-events.overrides.json'), '--out', out],
        { encoding: 'utf8' },
    );
    assert.match(stdout, /^overrides=emitEvent$/m);
    assert.deepEqual(names(JSON.parse(readFileSync(out, 'utf8'))), ['swap', 'emitSwapEvent', 'emitFlowEvent']);
});

test('the CLI reports no overrides when none are given', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'upload-idl-')), 'idl.json');
    const stdout = execFileSync(process.execPath, [join(here, 'to-codama.mjs'), '--idl', fixturePath('shank-events.json'), '--out', out], { encoding: 'utf8' });
    assert.match(stdout, /^overrides=$/m);
});

test('the CLI fails with a workflow error annotation on overrides that are not JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'upload-idl-'));
    writeFileSync(join(dir, 'bad.json'), '{ not json');
    const result = spawnSync(
        process.execPath,
        [join(here, 'to-codama.mjs'), '--idl', fixturePath('shank-events.json'), '--overrides', join(dir, 'bad.json'), '--out', join(dir, 'idl.json')],
        { encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^::error::.*bad\.json/m);
});

test('the CLI rejects an empty overrides path instead of converting without overrides', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'upload-idl-')), 'idl.json');
    const result = spawnSync(
        process.execPath,
        [join(here, 'to-codama.mjs'), '--idl', fixturePath('shank-events.json'), '--overrides=', '--out', out],
        { encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^::error::--overrides needs a path$/m);
    assert.equal(existsSync(out), false);
});
