# mcp-tool-lint

An [MCP](https://modelcontextprotocol.io) server that reviews the tool definitions of other MCP servers.

A model picks and calls a tool using only its name, description and input schema. When those are vague or loose, the model chooses the wrong tool or sends bad arguments. This server lets an assistant check them while you write or review a server.

It only reads definitions. It never connects to or runs the server being checked.

## Setup

Running the server needs Node.js 20 or later. The test runner (Vitest 5) needs 22.12 or later.

```sh
npm install
npm run build
npm test
```

### Connect a client

The server speaks MCP over stdio, so the client starts it for you. `--root` is the only directory it may read files from; it defaults to the working directory, which desktop clients do not set predictably, so pass it.

Claude Code:

```sh
claude mcp add tool-lint -- node /absolute/path/to/mcp-tool-lint/dist/index.js --root /absolute/path/to/your/project
```

Clients configured with JSON (such as Claude Desktop):

```json
{
    "mcpServers": {
        "tool-lint": {
            "command": "node",
            "args": ["/absolute/path/to/mcp-tool-lint/dist/index.js", "--root", "/absolute/path/to/your/project"]
        }
    }
}
```

Then save a server's `tools/list` result as JSON under the root and ask: "Lint the tools in tools.json". To try it first, point `--root` at `examples/` and use `sample-tools.json`.

## Tools

| Tool | Arguments | Returns |
| --- | --- | --- |
| `lint_tools` | `tools` or `path`; `minSeverity`, `ignoreRules`, `maxFindings` | Findings sorted worst first, counts per severity, a `truncated` flag |
| `explain_rule` | `ruleId` (optional) | Why a rule exists and how to fix it |
| `estimate_context_cost` | `tools` or `path`; `top` | Estimated total tokens and the largest tools |

`path` accepts a bare array, `{ "tools": [...] }`, or a saved JSON-RPC response `{ "result": { "tools": [...] } }`.

### How tools are defined

Each tool is registered in [src/server.ts](src/server.ts) with:

- **A description** that says what it does, when to use it and what it returns. The model reads this to choose.
- **`inputSchema`**, written in Zod. The SDK publishes it as JSON Schema, validates arguments against it before the handler runs, and types the handler's arguments from it, so the three cannot drift apart.
- **`outputSchema`**, so clients get typed `structuredContent`. The same data is also returned as JSON text for clients that only read text.
- **Annotations** (`readOnlyHint: true`, `openWorldHint: false`). These are hints a client may use, for example when deciding whether to ask for confirmation. They enforce nothing.

A test lists the server's own tools through a client and lints them: it must produce no findings.

### Rules

| Rule | Severity |
| --- | --- |
| `missing-name`, `duplicate-name`, `missing-description`, `invalid-input-schema`, `required-not-defined` | error |
| `invalid-name`, `short-description`, `long-description`, `similar-descriptions`, `parameter-missing-description`, `parameter-missing-type` | warning |
| `extra-properties-allowed`, `missing-read-only-hint` | info |

Severity means: **error**, a client or model cannot use the tool correctly; **warning**, likely to cause wrong choices or bad arguments; **info**, worth a look and often intentional.

## How bad calls are handled

MCP has two kinds of failure. A **tool error** is a normal result with `isError: true`; the model sees the message and can correct itself. A **protocol error** is a JSON-RPC error, meaning the request itself could not be served.

| Bad call | Result |
| --- | --- |
| Wrong type, value out of range, unknown rule ID | Tool error from the SDK's schema validation |
| Misspelled or extra argument | Tool error naming the argument |
| Both or neither of `tools` and `path` | Tool error saying to provide exactly one |
| Missing file, not JSON, no tool list, too large | Tool error saying what to change |
| Path outside `--root` | Tool error |
| Unexpected bug | Generic "Internal error"; details go to stderr only |
| Unknown tool name | Protocol error |

Expected failures throw `ToolInputError`, whose message is written to be shown to a model. One wrapper, `run`, turns it into a tool error and hides everything else. The SDK would otherwise forward any thrown message to the caller.

### File access

The `path` argument is chosen by a model, which may be acting on text it read elsewhere, so it is treated as untrusted:

- Only `.json` files, at most 1 MiB.
- The path must be inside `--root`, checked before touching the disk and again after resolving links.
- Parse errors never quote the file.

This limits accidents and prompt-injected reads. It is not a sandbox: anything under the root that is valid JSON with a tool list can be read, and a process that can rewrite the directory between the check and the read could get around the link check.

## Design tradeoffs

**Read definitions from data, not from a live server.** Connecting to the target would save a step, but it means running someone else's program with your permissions. The cost is that you export `tools/list` yourself.

**stdio only.** No ports, authentication or hosting, and the client controls the process lifetime. Sharing one instance with a team would need Streamable HTTP and authorization.

**Deterministic rules, no model calls.** Results are repeatable, free, offline and testable. The rules cannot judge whether a description is *accurate*.

**Thresholds are judgement calls.** Under 30 or over 1000 characters, and 80% shared words for "similar", are my choices, not part of the specification. `ignoreRules` lets a caller drop a rule that does not suit them.

**Strict input.** Rejecting unknown arguments means a typo fails loudly instead of silently using a default. The cost is less tolerance for clients that add extra fields.

**Three tools, not one per rule.** Every definition is sent to the model, so more tools cost context and make choosing harder.

**One handler per tool, rules in a plain module.** [src/rules.ts](src/rules.ts) knows nothing about MCP, so rules are unit tested directly and could back a command-line tool.

## Tests

- `test/rules.test.ts`: each rule, and malformed input.
- `test/load.test.ts`: file formats, limits, and escapes through `..` and links.
- `test/server.test.ts`: the same calls through a real MCP client in memory (2025 handshake), through the HTTP handler in process (2026-07-28), and against the built program over stdio.

The HTTP handler is used only to test the newer protocol without a network; the server itself ships stdio only.

## Limitations

- Only top-level parameters are checked; nested objects and `$ref` targets are not.
- Token figures are characters divided by four, not a tokenizer count, and clients differ in what they send.
- `similar-descriptions` compares words, so it misses two descriptions that say the same thing differently.
- The read-verb and similarity checks assume English.

Built with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`).
