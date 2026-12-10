#!/usr/bin/env node
import { statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createServer } from './server.js';

const { values } = parseArgs({ options: { root: { type: 'string' } } });
const root = path.resolve(values.root ?? process.cwd());

if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`mcp-tool-lint: --root is not a directory: ${root}`);
    process.exit(1);
}

// The factory is called per connection, so no state is shared between clients.
void serveStdio(() => createServer({ root }));
console.error(`mcp-tool-lint running on stdio, reading files under ${root}`);
