import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadToolsFile, MAX_FILE_BYTES, MAX_TOOLS, ToolInputError } from '../src/load.js';

let base: string;
let root: string;

beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'tool-lint-'));
    root = path.join(base, 'root');
    await mkdir(root);
    await mkdir(path.join(base, 'elsewhere'));
    await writeFile(path.join(base, 'elsewhere', 'secret.json'), '[{"name":"secret"}]');

    const files: Record<string, string> = {
        'array.json': '[{"name":"a"}]',
        'rpc.json': '{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"a"}]}}',
        'bom.json': '﻿{"tools":[{"name":"a"}]}',
        'broken.json': 'API_KEY=do-not-echo',
        'shape.json': '{"hello":1}',
        'empty.json': '[]',
        'scalar.json': '[1]',
        'many.json': JSON.stringify(Array.from({ length: MAX_TOOLS + 1 }, () => ({}))),
        'big.json': ' '.repeat(MAX_FILE_BYTES + 1),
        'notes.txt': '[]'
    };
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
    // A junction needs no special rights on Windows and is an ordinary directory link elsewhere.
    await symlink(path.join(base, 'elsewhere'), path.join(root, 'link'), 'junction');
});

afterAll(() => rm(base, { recursive: true, force: true }));

describe('loadToolsFile', () => {
    it.each(['array.json', 'rpc.json', 'bom.json'])('reads %s', async file => {
        await expect(loadToolsFile(root, file)).resolves.toEqual([{ name: 'a' }]);
    });

    it.each([
        ['../elsewhere/secret.json', /outside the allowed directory/],
        ['../does-not-exist.json', /outside the allowed directory/],
        ['link/secret.json', /outside the allowed directory/],
        ['missing.json', /File not found/],
        ['notes.txt', /Only \.json/],
        ['shape.json', /No tool list found/],
        ['empty.json', /empty/],
        ['scalar.json', /tools\[0\] is not an object/],
        ['many.json', /Too many tools/],
        ['big.json', /the limit is/]
    ])('rejects %s', async (file, message) => {
        const attempt = loadToolsFile(root, file);
        await expect(attempt).rejects.toThrow(ToolInputError);
        await expect(attempt).rejects.toThrow(message);
    });

    it('does not echo file contents when JSON is invalid', async () => {
        const error = await loadToolsFile(root, 'broken.json').catch((e: Error) => e);
        expect(error).toBeInstanceOf(ToolInputError);
        expect((error as Error).message).not.toContain('do-not-echo');
    });
});
