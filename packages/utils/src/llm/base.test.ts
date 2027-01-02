import { describe, expect, test } from 'bun:test';
import { BaseLLMModel } from './base';
import type { JsonArraySchema, ModelCapabilities } from './types';

class TestModel extends BaseLLMModel {
	protected modelCapabilities: ModelCapabilities;
	public constructor(caps: ModelCapabilities) {
		super();
		this.modelCapabilities = caps;
	}

	public wrapSchema(schema: Record<string, unknown>): Record<string, unknown> {
		return this.buildStructuredOutputSchema(schema);
	}

	public unwrap(text: string): string {
		return this.unwrapStructuredOutput(text);
	}
}

const SCORE_SCHEMA: JsonArraySchema = {
	type: 'array',
	items: {
		type: 'object',
		properties: {
			score: { type: 'number' },
		},
	},
};

describe('BaseLLMModel', () => {
	test('estimates prompt size at ~4 chars per token', () => {
		const model = new TestModel({ maxInputTokens: 100, maxOutputTokens: 100 });
		expect(model.calculatePromptSize('12345678')).toBe(2);
	});

	test('isWithinTokenLimit respects maxInputTokens', () => {
		const model = new TestModel({ maxInputTokens: 2, maxOutputTokens: 100 });
		expect(model.isWithinTokenLimit('12345678')).toBe(true); // 8 chars -> 2 tokens
		expect(model.isWithinTokenLimit('x'.repeat(12))).toBe(false); // 12 chars -> 3 tokens
	});

	test('computeBatchBudget caps input at 30% of maxInputTokens minus fixed prompt overhead', () => {
		const model = new TestModel({ maxInputTokens: 1000, maxOutputTokens: 1000 });
		const instructions = 'x'.repeat(40);
		const budget = model.computeBatchBudget(instructions, SCORE_SCHEMA);

		expect(budget.exceededOptimalContext).toBe(false);
		expect(budget.availableInputTokens).toBeGreaterThan(0);
		expect(budget.availableInputTokens).toBeLessThan(Math.floor(1000 * 0.3) - model.calculatePromptSize(instructions));
		expect(budget.maxItemsByOutput).toBeGreaterThan(0);
	});

	test('computeBatchBudget includes _key property overhead in output schema estimation', () => {
		const model = new TestModel({ maxInputTokens: 1000, maxOutputTokens: 200 });
		const budget = model.computeBatchBudget('hi', SCORE_SCHEMA);
		const schemaWithoutKeyEstimate = 13;
		const availableOutputTokens = 200 - Math.ceil(200 * 0.15);
		const maxWithoutKey = Math.floor(availableOutputTokens / schemaWithoutKeyEstimate);

		expect(budget.maxItemsByOutput).toBeLessThan(maxWithoutKey);
	});

	test('computeBatchBudget falls back to 90% limit with exceededOptimalContext when 30% cannot fit fixed prompt', () => {
		const model = new TestModel({ maxInputTokens: 150, maxOutputTokens: 1000 });
		const budget = model.computeBatchBudget('x'.repeat(40), SCORE_SCHEMA);

		expect(budget.exceededOptimalContext).toBe(true);
		expect(budget.availableInputTokens).toBeGreaterThan(0);
		expect(budget.availableInputTokens).toBeLessThan(Math.floor(150 * 0.9));
	});

	test('computeBatchBudget throws when the fixed prompt exceeds even the 90% input budget', () => {
		const model = new TestModel({ maxInputTokens: 40, maxOutputTokens: 1000 });
		expect(() => model.computeBatchBudget('x'.repeat(400), SCORE_SCHEMA)).toThrow(
			'Fixed prompt exceeds available input token budget',
		);
	});

	test('computeBatchBudget never returns a zero per-batch item cap', () => {
		const model = new TestModel({ maxInputTokens: 1000, maxOutputTokens: 10 });
		const budget = model.computeBatchBudget('hi', SCORE_SCHEMA);
		expect(budget.maxItemsByOutput).toBeGreaterThanOrEqual(1);
	});
});

describe('BaseLLMModel structured output', () => {
	const model = new TestModel({ maxInputTokens: 100, maxOutputTokens: 100 });

	test('wraps an array-rooted schema into a strict object root', () => {
		const wrapped = model.wrapSchema({
			type: 'array',
			items: {
				type: 'object',
				properties: {
					_key: { type: 'string' },
					name: { type: 'string' },
				},
			},
		});

		expect(wrapped).toEqual({
			type: 'object',
			properties: {
				results: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							_key: { type: 'string' },
							name: { type: 'string' },
						},
						required: ['_key', 'name'],
						additionalProperties: false,
					},
				},
			},
			required: ['results'],
			additionalProperties: false,
		});
	});

	test('makes every nested object strict recursively', () => {
		const wrapped = model.wrapSchema({
			type: 'array',
			items: {
				type: 'object',
				properties: {
					address: {
						type: 'object',
						properties: { city: { type: 'string' } },
					},
				},
			},
		});

		const { results } = wrapped.properties as {
			results: { items: { properties: { address: { required: string[]; additionalProperties: boolean } } } };
		};
		const address = results.items.properties.address;
		expect(address.required).toEqual(['city']);
		expect(address.additionalProperties).toBe(false);
	});

	test('unwraps the results array back into a plain array string', () => {
		const text = JSON.stringify({ results: [{ _key: 'a', score: 1 }] });
		expect(model.unwrap(text)).toBe(JSON.stringify([{ _key: 'a', score: 1 }]));
	});

	test('passes through text that is not the results wrapper', () => {
		const plainArray = JSON.stringify([{ _key: 'a' }]);
		expect(model.unwrap(plainArray)).toBe(plainArray);
		expect(model.unwrap('not json')).toBe('not json');
	});
});
