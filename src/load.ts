import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ToolDefinition } from './rules.js';

export const MAX_TOOLS = 500;
export const MAX_FILE_BYTES = 1024 * 1024;

/** An expected failure. Its message is written for the caller and is safe to show to a model. */
export class ToolInputError extends Error {}

function isInside(root: string, target: string): boolean {
    const relative = path.relative(root, target);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Reads tool definitions from a JSON file under `root`. The path comes from a model, so it is
 * treated as untrusted: .json only, inside the root (also after following links), size capped,
 * and no file contents echoed back in errors.
 */
export async function loadToolsFile(root: string, requested: string): Promise<ToolDefinition[]> {
    const outside = new ToolInputError(`"${requested}" is outside the allowed directory. Use a path under the server's --root.`);
    const resolved = path.resolve(root, requested);
    const realRoot = await realpath(root);

    // Checked before touching the disk, so outside paths do not reveal whether a file exists.
    if (!isInside(path.resolve(root), resolved) && !isInside(realRoot, resolved)) throw outside;
    if (path.extname(resolved).toLowerCase() !== '.json') {
        throw new ToolInputError('Only .json files can be read.');
    }

    let real: string;
    try {
        real = await realpath(resolved);
    } catch {
        throw new ToolInputError(`File not found: "${requested}". Paths are relative to the server's --root.`);
    }
    if (!isInside(realRoot, real)) throw outside;

    const info = await stat(real);
    if (!info.isFile()) throw new ToolInputError(`"${requested}" is not a file.`);
    if (info.size > MAX_FILE_BYTES) {
        throw new ToolInputError(`File is ${info.size} bytes; the limit is ${MAX_FILE_BYTES}.`);
    }

    const text = (await readFile(real, 'utf8')).replace(/^﻿/, '');
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        // The parser's own message quotes the file, so it is deliberately not passed on.
        throw new ToolInputError(`"${requested}" is not valid JSON.`);
    }
    return extractTools(parsed);
}

/** Accepts a bare array, a { tools } object, or a saved tools/list JSON-RPC response. */
export function extractTools(parsed: unknown): ToolDefinition[] {
    const body = parsed as { tools?: unknown; result?: { tools?: unknown } } | null;
    const tools = Array.isArray(parsed) ? parsed : (body?.tools ?? body?.result?.tools);

    if (!Array.isArray(tools)) {
        throw new ToolInputError('No tool list found. Expected an array, { "tools": [...] } or { "result": { "tools": [...] } }.');
    }
    if (tools.length === 0) throw new ToolInputError('The tool list is empty.');
    if (tools.length > MAX_TOOLS) throw new ToolInputError(`Too many tools: ${tools.length}; the limit is ${MAX_TOOLS}.`);

    return tools.map((tool, index) => {
        if (typeof tool !== 'object' || tool === null || Array.isArray(tool)) {
            throw new ToolInputError(`tools[${index}] is not an object.`);
        }
        return tool as ToolDefinition;
    });
}
