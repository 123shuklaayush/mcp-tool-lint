// Pure lint logic. Nothing in this file knows about MCP transports or the file system,
// so every rule can be unit tested with plain objects.

export type ToolDefinition = Record<string, unknown>;

export const SEVERITIES = ['error', 'warning', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

interface RuleDoc {
    severity: Severity;
    summary: string;
    rationale: string;
    fix: string;
}

export const RULES = {
    'missing-name': {
        severity: 'error',
        summary: 'Tool has no string "name".',
        rationale: 'A client cannot call a tool it cannot name.',
        fix: 'Add a unique name such as "search_orders".'
    },
    'invalid-name': {
        severity: 'warning',
        summary: 'Name is longer than 128 characters or uses characters outside A-Z a-z 0-9 _ - .',
        rationale: 'The MCP specification says names SHOULD stay within this set; other characters may break clients.',
        fix: 'Use letters, digits, underscore, hyphen or dot.'
    },
    'duplicate-name': {
        severity: 'error',
        summary: 'Two or more tools share a name.',
        rationale: 'A call by name becomes ambiguous.',
        fix: 'Give every tool a distinct name.'
    },
    'missing-description': {
        severity: 'error',
        summary: 'Tool has no description.',
        rationale: 'The description is the main thing a model reads when choosing a tool.',
        fix: 'Say what the tool does, when to use it and what it returns.'
    },
    'short-description': {
        severity: 'warning',
        summary: 'Description is under 30 characters.',
        rationale: 'A very short description rarely says when to use this tool instead of another.',
        fix: 'Add when to use it, what it returns and any limits.'
    },
    'long-description': {
        severity: 'warning',
        summary: 'Description is over 1000 characters.',
        rationale: 'Clients usually send every description to the model, so long ones cost context on each request.',
        fix: 'Keep what affects tool choice; move reference material elsewhere.'
    },
    'similar-descriptions': {
        severity: 'warning',
        summary: 'Two tools have nearly the same description.',
        rationale: 'The model has little to go on when choosing between them.',
        fix: 'State what makes each one different, or merge them.'
    },
    'invalid-input-schema': {
        severity: 'error',
        summary: 'inputSchema is missing or is not a JSON Schema of type "object".',
        rationale: 'MCP tool arguments are always a JSON object.',
        fix: 'Use { "type": "object", "properties": { ... } }.'
    },
    'required-not-defined': {
        severity: 'error',
        summary: '"required" lists a parameter that "properties" does not define.',
        rationale: 'The caller is told to send a value it knows nothing about.',
        fix: 'Define the parameter or remove it from "required".'
    },
    'parameter-missing-description': {
        severity: 'warning',
        summary: 'A top-level parameter has no description.',
        rationale: 'The model has to guess the format and meaning from the name.',
        fix: 'Describe the format, units and an example value.'
    },
    'parameter-missing-type': {
        severity: 'warning',
        summary: 'A top-level parameter declares no type, enum, const or composed schema.',
        rationale: 'Any value passes validation, so bad calls reach your handler.',
        fix: 'Add "type", or "enum" for a fixed set of values.'
    },
    'extra-properties-allowed': {
        severity: 'info',
        summary: 'inputSchema does not set "additionalProperties": false.',
        rationale: 'A misspelled argument can be silently ignored instead of rejected.',
        fix: 'Set "additionalProperties": false (z.strictObject in Zod).'
    },
    'missing-read-only-hint': {
        severity: 'info',
        summary: 'Name suggests a read, but annotations.readOnlyHint is not true.',
        rationale: 'readOnlyHint defaults to false, so a client may treat the tool as one that changes data.',
        fix: 'Set annotations.readOnlyHint to true if the tool changes nothing.'
    }
} satisfies Record<string, RuleDoc>;

export type RuleId = keyof typeof RULES;
export const RULE_IDS = Object.keys(RULES) as [RuleId, ...RuleId[]];

export interface Finding {
    ruleId: RuleId;
    severity: Severity;
    tool: string;
    message: string;
}

const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const READ_VERB = /^(get|list|search|read|find|fetch|describe)([_.\-A-Z]|$)/;
const SHORT_DESCRIPTION = 30;
const LONG_DESCRIPTION = 1000;
const SIMILARITY_THRESHOLD = 0.8;

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function words(text: string): Set<string> {
    return new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
}

/** Jaccard similarity: shared words divided by all words. */
function similarity(a: Set<string>, b: Set<string>): number {
    let shared = 0;
    for (const word of a) if (b.has(word)) shared++;
    const total = a.size + b.size - shared;
    return total === 0 ? 0 : shared / total;
}

export function lintTools(tools: ToolDefinition[]): Finding[] {
    const findings: Finding[] = [];
    const report = (ruleId: RuleId, tool: string, message: string = RULES[ruleId].summary) =>
        findings.push({ ruleId, severity: RULES[ruleId].severity, tool, message });

    const seenNames = new Set<string>();
    const described: { label: string; words: Set<string> }[] = [];

    tools.forEach((tool, index) => {
        const name = typeof tool.name === 'string' && tool.name !== '' ? tool.name : undefined;
        const label = name ?? `tools[${index}]`;

        if (name === undefined) {
            report('missing-name', label);
        } else {
            if (!NAME_PATTERN.test(name)) report('invalid-name', label);
            if (seenNames.has(name)) report('duplicate-name', label);
            seenNames.add(name);
            if (READ_VERB.test(name) && !(isObject(tool.annotations) && tool.annotations.readOnlyHint === true)) {
                report('missing-read-only-hint', label);
            }
        }

        const description = typeof tool.description === 'string' ? tool.description.trim() : '';
        if (description === '') {
            report('missing-description', label);
        } else {
            if (description.length < SHORT_DESCRIPTION) report('short-description', label);
            if (description.length > LONG_DESCRIPTION) report('long-description', label);
            const own = words(description);
            const twin = described.find(other => similarity(own, other.words) >= SIMILARITY_THRESHOLD);
            if (twin) report('similar-descriptions', label, `Description is nearly the same as that of "${twin.label}".`);
            described.push({ label, words: own });
        }

        lintInputSchema(tool.inputSchema, label, report);
    });

    return findings;
}

function lintInputSchema(schema: unknown, label: string, report: (ruleId: RuleId, tool: string, message?: string) => void): void {
    if (!isObject(schema) || schema.type !== 'object') {
        report('invalid-input-schema', label);
        return;
    }
    const properties = isObject(schema.properties) ? schema.properties : {};

    if (Array.isArray(schema.required)) {
        for (const key of schema.required) {
            if (typeof key === 'string' && !Object.hasOwn(properties, key)) {
                report('required-not-defined', label, `Required parameter "${key}" is not defined in "properties".`);
            }
        }
    }

    for (const [key, property] of Object.entries(properties)) {
        const definition = isObject(property) ? property : {};
        // A $ref carries its description and type in the referenced schema, which we do not resolve.
        if ('$ref' in definition) continue;
        if (typeof definition.description !== 'string' || definition.description.trim() === '') {
            report('parameter-missing-description', label, `Parameter "${key}" has no description.`);
        }
        if (!['type', 'enum', 'const', 'anyOf', 'oneOf', 'allOf'].some(keyword => keyword in definition)) {
            report('parameter-missing-type', label, `Parameter "${key}" declares no type.`);
        }
    }

    if (schema.additionalProperties !== false) report('extra-properties-allowed', label);
}

/**
 * Rough size of what a client would send to a model for one tool. Four characters per token
 * is a common rule of thumb for English text; real counts depend on the model's tokenizer.
 */
export function estimateTokens(tool: ToolDefinition): number {
    const { name, description, inputSchema } = tool;
    return Math.ceil(JSON.stringify({ name, description, inputSchema }).length / 4);
}
