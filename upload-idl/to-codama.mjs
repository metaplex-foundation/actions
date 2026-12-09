#!/usr/bin/env node
// node to-codama.mjs --idl <path> --out <path> [--program-id <address>] [--overrides <path>]
// Prints `format=codama|anchor`, `zlib_bytes=<n>` (the size the IDL takes on
// chain), `overrides=<names>` (the instructions an overrides file
// replaced, comma separated) and `account_overrides=<names>` (the accounts it
// corrected); fails with a workflow error annotation.

import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { deflateSync } from 'node:zlib';

import { convertIdl } from './convert.mjs';

try {
    const { values } = parseArgs({
        options: {
            idl: { type: 'string' },
            out: { type: 'string' },
            overrides: { type: 'string' },
            'program-id': { type: 'string' },
        },
    });
    if (!values.idl || !values.out) {
        throw new Error('usage: to-codama.mjs --idl <path> --out <path> [--program-id <address>] [--overrides <path>]');
    }
    const readJson = (path) => {
        try {
            return JSON.parse(readFileSync(path, 'utf8'));
        } catch (error) {
            throw new Error(`cannot read ${path}: ${error.message}`);
        }
    };
    const idl = readJson(values.idl);
    // An empty path is a caller's mistake, not "no overrides": converting
    // without them would publish the IDL the overrides exist to correct.
    if (values.overrides === '') throw new Error('--overrides needs a path');
    const overrides = values.overrides !== undefined ? readJson(values.overrides) : undefined;
    const { format, content, overridden, overriddenAccounts } = convertIdl(idl, { programId: values['program-id'], overrides });
    // Compact: every byte of the IDL is paid for in rent.
    const json = JSON.stringify(content);
    writeFileSync(values.out, json);
    console.log(`format=${format}`);
    console.log(`zlib_bytes=${deflateSync(json).length}`);
    console.log(`overrides=${overridden.join(',')}`);
    console.log(`account_overrides=${overriddenAccounts.join(',')}`);
} catch (error) {
    console.log(`::error::${String(error.message ?? error).replace(/\r?\n/g, ' ')}`);
    process.exit(1);
}
