import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { lintTools, type ToolDefinition } from '../src/rules.js';
import { createServer, run } from '../src/server.js';

const projectDir = fileURLToPath(new URL('..', import.meta.url));
const root = fileURLToPath(new URL('../examples', import.meta.url));
const clientInfo = { name: 'test-client', version: '1.0.0' };

// The same checks run against each way of connecting.
const connections: Record<string, () => Promise<{ client: Client; close: () => Promise<void> }>> = {
    'in memory (2025 handshake)': async () => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        const server = createServer({ root });
        await server.connect(serverSide);
        const client = new Client(clientInfo);
        await client.connect(clientSide);
        return { client, close: () => client.close() };
    },
    'HTTP handler in process (2026-07-28)': async () => {
        const handler = createMcpHandler(() => createServer({ root }));
        const client = new Client(clientInfo, { versionNegotiation: { mode: 'auto' } });
        await client.connect(
            new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
                fetch: (url, init) => handler.fetch(new Request(url, init))
            })
        );
        return {
            client,
            close: async () => {
                await client.close();
                await handler.close();
            }
        };
    },
    // Spawns the built program, which is what a desktop MCP client does. `npm test` builds first.
    'stdio subprocess': async () => {
        const client = new Client(clientInfo, { versionNegotiation: { mode: 'auto' } });
        await client.connect(
            new StdioClientTransport({
                command: process.execPath,
                args: ['dist/index.js', '--root', 'examples'],
                cwd: projectDir
            })
        );
        return { client, close: () => client.close() };
    }
};

describe.each(Object.entries(connections))('client over %s', (protocol, connect) => {
    let client: Client;
    let close: () => Promise<void>;
    beforeAll(async () => ({ client, close } = await connect()), 30_000);
    afterAll(() => close());

    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const text = (result: Awaited<ReturnType<typeof call>>) => (result.content[0] as { text: string }).text;

    it('negotiates the expected protocol version', () => {
        const expected = protocol.includes('2025') ? /^2025-/ : /^2026-07-28$/;
        expect(client.getNegotiatedProtocolVersion()).toMatch(expected);
    });

    it('lists tools that pass their own linter', async () => {
        const { tools } = await client.listTools();
        expect(tools.map(t => t.name).sort()).toEqual(['estimate_context_cost', 'explain_rule', 'lint_tools']);
        expect(lintTools(tools as unknown as ToolDefinition[])).toEqual([]);
    });

    it('lints a file, worst findings first', async () => {
        const result = await call('lint_tools', { path: 'sample-tools.json' });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
            toolCount: 4,
            truncated: false,
            findings: expect.arrayContaining([expect.objectContaining({ ruleId: 'required-not-defined' })])
        });
        const { findings } = result.structuredContent as { findings: { severity: string }[] };
        expect(findings[0]!.severity).toBe('error');
        expect(findings.at(-1)!.severity).toBe('info');
    });

    it('applies filters and reports truncation', async () => {
        const result = await call('lint_tools', {
            path: 'sample-tools.json',
            minSeverity: 'error',
            ignoreRules: ['required-not-defined'],
            maxFindings: 1
        });
        expect(result.structuredContent).toMatchObject({ counts: { error: 2, warning: 0, info: 0 }, truncated: true });
    });

    it('lints inline definitions', async () => {
        const result = await call('lint_tools', { tools: [{ name: 'x' }] });
        expect(result.structuredContent).toMatchObject({ toolCount: 1, counts: { error: 2 } });
    });

    it('explains one rule or all of them', async () => {
        const one = await call('explain_rule', { ruleId: 'missing-name' });
        expect(one.structuredContent).toMatchObject({ rules: [{ ruleId: 'missing-name', severity: 'error' }] });
        const all = await call('explain_rule', {});
        expect((all.structuredContent as { rules: unknown[] }).rules.length).toBeGreaterThan(10);
    });

    it('ranks tools by estimated size', async () => {
        const result = await call('estimate_context_cost', { path: 'sample-tools.json', top: 2 });
        const { largest, toolCount } = result.structuredContent as {
            toolCount: number;
            largest: { estimatedTokens: number }[];
        };
        expect(toolCount).toBe(4);
        expect(largest).toHaveLength(2);
        expect(largest[0]!.estimatedTokens).toBeGreaterThanOrEqual(largest[1]!.estimatedTokens);
    });

    it.each([
        ['neither source', 'lint_tools', {}, /exactly one/],
        ['both sources', 'lint_tools', { path: 'a.json', tools: [{}] }, /exactly one/],
        ['a path outside the root', 'lint_tools', { path: '../package.json' }, /outside the allowed directory/],
        ['a wrong type', 'lint_tools', { path: 5 }, /Input validation error/],
        ['a misspelled argument', 'lint_tools', { path: 'a.json', minSeverty: 'error' }, /minSeverty/],
        ['an unknown rule', 'explain_rule', { ruleId: 'nope' }, /Input validation error/],
        ['a value out of range', 'estimate_context_cost', { tools: [{}], top: 0 }, /Input validation error/]
    ])('returns a tool error for %s', async (_, name, args, message) => {
        const result = await call(name, args);
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(message);
    });

    it('rejects an unknown tool as a protocol error', async () => {
        await expect(call('no_such_tool', {})).rejects.toThrow(/no_such_tool/);
    });
});

describe('run', () => {
    it('hides the details of unexpected errors', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const result = await run(async () => {
            throw new Error('database password is hunter2');
        });
        expect(result).toEqual({ content: [{ type: 'text', text: 'Internal error. See the server log.' }], isError: true });
        expect(log).toHaveBeenCalled();
        log.mockRestore();
    });
});
