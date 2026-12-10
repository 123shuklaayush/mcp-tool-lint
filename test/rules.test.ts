import { describe, expect, it } from 'vitest';
import { estimateTokens, lintTools, type RuleId, type ToolDefinition } from '../src/rules.js';

const good: ToolDefinition = {
    name: 'search_orders',
    description: 'Search orders by customer email. Returns at most 20 matches, newest first.',
    inputSchema: {
        type: 'object',
        properties: { email: { type: 'string', description: 'Customer email address.' } },
        required: ['email'],
        additionalProperties: false
    },
    annotations: { readOnlyHint: true }
};

const ids = (...tools: ToolDefinition[]): RuleId[] => lintTools(tools).map(f => f.ruleId);
const withSchema = (inputSchema: unknown) => ({ ...good, inputSchema });

describe('lintTools', () => {
    it('reports nothing for a well-defined tool', () => {
        expect(lintTools([good])).toEqual([]);
    });

    it.each<[RuleId, ToolDefinition]>([
        ['missing-name', { ...good, name: undefined }],
        ['invalid-name', { ...good, name: 'search orders' }],
        ['missing-description', { ...good, description: '   ' }],
        ['short-description', { ...good, description: 'Searches orders.' }],
        ['long-description', { ...good, description: 'word '.repeat(300) }],
        ['invalid-input-schema', withSchema(undefined)],
        ['invalid-input-schema', withSchema({ type: 'string' })],
        ['required-not-defined', withSchema({ type: 'object', required: ['id'], additionalProperties: false })],
        ['extra-properties-allowed', withSchema({ type: 'object' })],
        ['missing-read-only-hint', { ...good, annotations: undefined }]
    ])('reports %s', (ruleId, tool) => {
        expect(ids(tool)).toEqual([ruleId]);
    });

    it('reports a parameter with no type and no description', () => {
        const tool = withSchema({ type: 'object', properties: { q: {} }, additionalProperties: false });
        expect(ids(tool)).toEqual(['parameter-missing-description', 'parameter-missing-type']);
    });

    it('does not judge a $ref parameter it cannot resolve', () => {
        const tool = withSchema({ type: 'object', properties: { q: { $ref: '#/$defs/q' } }, additionalProperties: false });
        expect(ids(tool)).toEqual([]);
    });

    it('does not treat "getaway" as a read verb', () => {
        expect(ids({ ...good, name: 'getaway_booking', annotations: undefined })).toEqual([]);
    });

    it('reports duplicate names and overlapping descriptions', () => {
        expect(ids(good, good)).toEqual(['duplicate-name', 'similar-descriptions']);
    });

    it('survives malformed values', () => {
        const tool = { name: 7, description: 9, inputSchema: { type: 'object', properties: 'nope', required: 'nope' } };
        expect(ids(tool)).toEqual(['missing-name', 'missing-description', 'extra-properties-allowed']);
    });
});

describe('estimateTokens', () => {
    it('grows with the definition', () => {
        expect(estimateTokens(good)).toBeGreaterThan(estimateTokens({ name: 'a' }));
    });
});
