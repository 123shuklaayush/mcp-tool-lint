import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { loadToolsFile, MAX_TOOLS, ToolInputError } from './load.js';
import { estimateTokens, lintTools, RULE_IDS, RULES, SEVERITIES, type ToolDefinition } from './rules.js';

const severity = z.enum(SEVERITIES);
const ruleId = z.enum(RULE_IDS);

// Both analysis tools accept the same two ways of supplying definitions.
const source = {
    tools: z
        .array(z.record(z.string(), z.unknown()))
        .min(1)
        .max(MAX_TOOLS)
        .optional()
        .describe('Tool definitions as returned by tools/list. Give this or "path", not both.'),
    path: z
        .string()
        .min(1)
        .optional()
        .describe('A .json file holding the tool list, relative to the server\'s root directory, e.g. "tools.json".')
};

const readOnly = { readOnlyHint: true, openWorldHint: false };

export function createServer({ root }: { root: string }): McpServer {
    const server = new McpServer({ name: 'mcp-tool-lint', version: '0.1.0' });

    async function resolveTools(args: { tools?: ToolDefinition[]; path?: string }): Promise<ToolDefinition[]> {
        if ((args.tools === undefined) === (args.path === undefined)) {
            throw new ToolInputError('Provide exactly one of "tools" or "path".');
        }
        return args.tools ?? loadToolsFile(root, args.path!);
    }

    server.registerTool(
        'lint_tools',
        {
            title: 'Lint MCP tool definitions',
            description:
                'Check MCP tool definitions for problems that make a model choose or call tools badly: missing or ' +
                'overlapping descriptions, weak input schemas and naming issues. Use it when writing or reviewing an ' +
                'MCP server. Returns findings with severity; call explain_rule for how to fix one.',
            inputSchema: z.strictObject({
                ...source,
                minSeverity: severity.default('info').describe('Hide findings below this severity.'),
                ignoreRules: z.array(ruleId).default([]).describe('Rule IDs to leave out of the results.'),
                maxFindings: z.number().int().min(1).max(500).default(100).describe('Most findings to return, worst first.')
            }),
            outputSchema: z.object({
                toolCount: z.number(),
                counts: z.object({ error: z.number(), warning: z.number(), info: z.number() }),
                findings: z.array(z.object({ ruleId, severity, tool: z.string(), message: z.string() })),
                truncated: z.boolean()
            }),
            annotations: readOnly
        },
        args =>
            run(async () => {
                const tools = await resolveTools(args);
                const rank = (value: (typeof SEVERITIES)[number]) => SEVERITIES.indexOf(value);
                const matching = lintTools(tools)
                    .filter(f => rank(f.severity) <= rank(args.minSeverity) && !args.ignoreRules.includes(f.ruleId))
                    .sort((a, b) => rank(a.severity) - rank(b.severity));
                const counts = { error: 0, warning: 0, info: 0 };
                for (const finding of matching) counts[finding.severity]++;
                return {
                    toolCount: tools.length,
                    counts,
                    findings: matching.slice(0, args.maxFindings),
                    truncated: matching.length > args.maxFindings
                };
            })
    );

    server.registerTool(
        'explain_rule',
        {
            title: 'Explain a lint rule',
            description:
                'Explain why a lint_tools rule matters and how to fix a finding. Omit ruleId to list every rule ' +
                'with its severity.',
            inputSchema: z.strictObject({
                ruleId: ruleId.optional().describe('A ruleId from a lint_tools finding.')
            }),
            outputSchema: z.object({
                rules: z.array(
                    z.object({ ruleId, severity, summary: z.string(), rationale: z.string(), fix: z.string() })
                )
            }),
            annotations: readOnly
        },
        args =>
            run(async () => ({
                rules: (args.ruleId ? [args.ruleId] : RULE_IDS).map(id => ({ ruleId: id, ...RULES[id] }))
            }))
    );

    server.registerTool(
        'estimate_context_cost',
        {
            title: 'Estimate context cost of tool definitions',
            description:
                'Estimate how many tokens a set of MCP tool definitions adds to a model\'s context, and which tools ' +
                'are largest. Use it to decide what to shorten or split. The figures are rough estimates, not a ' +
                'tokenizer count.',
            inputSchema: z.strictObject({
                ...source,
                top: z.number().int().min(1).max(50).default(10).describe('How many of the largest tools to list.')
            }),
            outputSchema: z.object({
                toolCount: z.number(),
                totalEstimatedTokens: z.number(),
                method: z.string(),
                largest: z.array(z.object({ tool: z.string(), estimatedTokens: z.number() }))
            }),
            annotations: readOnly
        },
        args =>
            run(async () => {
                const tools = await resolveTools(args);
                const sizes = tools.map((tool, index) => ({
                    tool: typeof tool.name === 'string' ? tool.name : `tools[${index}]`,
                    estimatedTokens: estimateTokens(tool)
                }));
                return {
                    toolCount: tools.length,
                    totalEstimatedTokens: sizes.reduce((sum, size) => sum + size.estimatedTokens, 0),
                    method: 'Characters of name, description and inputSchema as JSON, divided by 4.',
                    largest: sizes.sort((a, b) => b.estimatedTokens - a.estimatedTokens).slice(0, args.top)
                };
            })
    );

    return server;
}

/**
 * One place that turns results and failures into MCP tool results. Expected failures keep
 * their message so the model can correct itself. Anything else is a bug: log it to stderr
 * (stdout belongs to the protocol) and tell the caller nothing about internals.
 */
export async function run(work: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
    try {
        const result = await work();
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
        if (!(error instanceof ToolInputError)) console.error(error);
        const text = error instanceof ToolInputError ? error.message : 'Internal error. See the server log.';
        return { content: [{ type: 'text', text }], isError: true };
    }
}
