import { describe, expect, test } from 'bun:test';
import type { TokenUsage } from '@maat-tools/contracts';
import { BaseLLMModel } from './base';
import { BatchLLMRequest } from './batch';
import type { JsonArraySchema, LLMInput, LLMModel, LLMOutput, ModelCapabilities } from './types';

const SCORE_SCHEMA: JsonArraySchema = {
	type: 'array',
	items: {
		type: 'object',
		properties: { score: { type: 'number' } },
	},
};

type Responder = (keys: string[]) => Array<Record<string, unknown>>;

class FakeModel extends BaseLLMModel implements LLMModel {
	public lastInput?: LLMInput;
	protected modelCapabilities: ModelCapabilities;

	public constructor(
		caps: ModelCapabilities,
		private responder: Responder = (keys) => keys.map((k, i) => ({ _key: k, score: i })),
	) {
		super();
		this.modelCapabilities = caps;
	}

	public getCapabilities(): ModelCapabilities {
		return this.modelCapabilities;
	}

	public async call(input: LLMInput): Promise<LLMOutput> {
		this.lastInput = input;
		const keys = [...(input.context ?? '').matchAll(/--- Item \d+ \(key: ([^)]+)\) ---/g)].map((m) => m[1] as string);
		return {
			response: JSON.stringify(this.responder(keys)),
			usage: { inputTokens: keys.length * 10, outputTokens: keys.length * 5, estimated: false },
		};
	}
}

const BIG_CAPS: ModelCapabilities = { maxInputTokens: 1000, maxOutputTokens: 1000 };

function packItems(count: number, len = 4): { serialized: string; identifier: string }[] {
	return Array.from({ length: count }, (_, i) => ({
		serialized: 'x'.repeat(len),
		identifier: `id-${i}`,
	}));
}

function itemTokensAt(model: FakeModel, serialized: string, index: number): number {
	const prefix = index > 0 ? '\n\n' : '';
	return model.calculatePromptSize(`${prefix}--- Item ${index + 1} (key: k${index}) ---\n${serialized}`);
}

describe('BatchLLMRequest.packBatches', () => {
	test('packs everything into one batch when it fits', () => {
		const req = new BatchLLMRequest(new FakeModel(BIG_CAPS));
		const batches = req.packBatches(packItems(5), {
			availableInputTokens: 1000,
			maxItemsByOutput: 100,
		});
		expect(batches).toHaveLength(1);
		expect(batches[0]).toHaveLength(5);
	});

	test('accounts for per-item header and separator overhead when splitting by input budget', () => {
		const model = new FakeModel(BIG_CAPS);
		const req = new BatchLLMRequest(model);
		const payload = 'x'.repeat(40);
		const twoItemBudget = itemTokensAt(model, payload, 0) + itemTokensAt(model, payload, 1);

		const batches = req.packBatches(packItems(6, 40), {
			availableInputTokens: twoItemBudget,
			maxItemsByOutput: 100,
		});
		expect(batches.map((b) => b.length)).toEqual([2, 2, 2]);
		expect(batches.flat()).toHaveLength(6);

		const payloadOnlyBudget = model.calculatePromptSize(payload) * 2;
		const headerAwareBatches = req.packBatches(packItems(2, 40), {
			availableInputTokens: payloadOnlyBudget,
			maxItemsByOutput: 100,
		});
		expect(headerAwareBatches.map((b) => b.length)).toEqual([1, 1]);
	});

	test('caps batch size at 20 items by default and supports custom maxBatchSize', () => {
		const req = new BatchLLMRequest(new FakeModel(BIG_CAPS));
		const defaultBatches = req.packBatches(packItems(25), {
			availableInputTokens: 10_000,
			maxItemsByOutput: 100,
		});
		expect(defaultBatches.map((b) => b.length)).toEqual([20, 5]);

		const customBatches = req.packBatches(packItems(7), {
			availableInputTokens: 10_000,
			maxItemsByOutput: 100,
			maxBatchSize: 3,
		});
		expect(customBatches.map((b) => b.length)).toEqual([3, 3, 1]);
	});

	test('throws for invalid maxBatchSize', () => {
		const req = new BatchLLMRequest(new FakeModel(BIG_CAPS));
		for (const invalid of [0, -1, 2.5, Number.NaN]) {
			expect(() =>
				req.packBatches(packItems(2), {
					availableInputTokens: 1000,
					maxItemsByOutput: 100,
					maxBatchSize: invalid,
				}),
			).toThrow('maxBatchSize');
		}
	});

	test('splits when the output item cap is tight', () => {
		const req = new BatchLLMRequest(new FakeModel(BIG_CAPS));
		const batches = req.packBatches(packItems(5), {
			availableInputTokens: 1000,
			maxItemsByOutput: 2,
		});
		expect(batches.map((b) => b.length)).toEqual([2, 2, 1]);
	});

	test('returns no batches for empty input', () => {
		const req = new BatchLLMRequest(new FakeModel(BIG_CAPS));
		expect(req.packBatches([], { availableInputTokens: 1000, maxItemsByOutput: 100 })).toEqual([]);
	});
});

describe('BatchLLMRequest.packBatches — boundary math', () => {
	const model = new FakeModel(BIG_CAPS);
	const req = new BatchLLMRequest(model);
	const sized = (chars: number, id: string) => ({ serialized: 'x'.repeat(chars), identifier: id });

	test('an item whose tokens including header exactly hit the remaining budget still fits', () => {
		const payload = 'x'.repeat(40);
		const exactBudget = itemTokensAt(model, payload, 0) + itemTokensAt(model, payload, 1);
		const batches = req.packBatches([sized(40, 'a'), sized(40, 'b')], {
			availableInputTokens: exactBudget,
			maxItemsByOutput: 100,
		});
		expect(batches).toHaveLength(1);
		expect(batches[0]).toHaveLength(2);
	});

	test('a single item larger than the entire input budget is kept, not dropped', () => {
		const batches = req.packBatches([sized(400, 'big')], {
			availableInputTokens: 5,
			maxItemsByOutput: 100,
		});
		expect(batches).toHaveLength(1);
		expect(batches[0]).toHaveLength(1);
	});

	test('consecutive oversized items each land in their own batch', () => {
		const batches = req.packBatches([sized(400, 'a'), sized(400, 'b')], {
			availableInputTokens: 5,
			maxItemsByOutput: 100,
		});
		expect(batches.map((b) => b.length)).toEqual([1, 1]);
	});

	test('maxItemsByOutput of 1 puts every item in its own batch', () => {
		const batches = req.packBatches(packItems(3), {
			availableInputTokens: 1000,
			maxItemsByOutput: 1,
		});
		expect(batches.map((b) => b.length)).toEqual([1, 1, 1]);
	});

	test('the running input total resets after a split', () => {
		const payload = 'x'.repeat(40);
		const twoItemBudget = itemTokensAt(model, payload, 0) + itemTokensAt(model, payload, 1);
		const batches = req.packBatches(packItems(3, 40), {
			availableInputTokens: twoItemBudget,
			maxItemsByOutput: 100,
		});
		expect(batches.map((b) => b.length)).toEqual([2, 1]);
	});
});

describe('BatchLLMRequest.executeBatch', () => {
	const batch = [
		{ serialized: 'AAA', identifier: 'id-a' },
		{ serialized: 'BBB', identifier: 'id-b' },
	];

	test('maps each result back to its item using short k0/k1 keys, strips _key, and reports usage', async () => {
		const model = new FakeModel(BIG_CAPS);
		const usages: TokenUsage[] = [];
		const out = await new BatchLLMRequest(model).executeBatch({
			batch,
			instructions: 'do it',
			responseSchema: SCORE_SCHEMA,
			onTokenUsage: (usage) => usages.push(usage),
		});

		expect(out.result).toHaveLength(2);
		expect(out.result[0]?.item).toBe(batch[0]);
		expect(out.result[1]?.item).toBe(batch[1]);
		expect(out.result[0]?.result).toEqual({ score: 0 });
		expect(out.result[1]?.result).toEqual({ score: 1 });
		expect(out.usage).toEqual({ inputTokens: 20, outputTokens: 10, estimated: false });
		expect(usages).toEqual([{ inputTokens: 20, outputTokens: 10, estimated: false }]);
	});

	test('builds a short-keyed context (k0, k1) and wraps the schema with a _key property', async () => {
		const model = new FakeModel(BIG_CAPS);
		await new BatchLLMRequest(model).executeBatch({
			batch,
			instructions: 'do it',
			responseSchema: SCORE_SCHEMA,
		});

		const input = model.lastInput;
		expect(input?.context).toContain('--- Item 1 (key: k0) ---');
		expect(input?.context).toContain('--- Item 2 (key: k1) ---');
		expect(input?.context).toContain('AAA');
		expect(input?.responseFormat).toBe('json');
		if (input?.responseFormat === 'json') {
			const wrapped = input.responseSchema as { items: { properties: Record<string, unknown> } };
			expect(wrapped.items.properties).toHaveProperty('_key');
		}
	});

	test('matches items even when the model returns results out of order', async () => {
		const model = new FakeModel(BIG_CAPS, (keys) => keys.map((k, i) => ({ _key: k, score: i })).reverse());
		const out = await new BatchLLMRequest(model).executeBatch({
			batch,
			instructions: 'i',
			responseSchema: SCORE_SCHEMA,
		});
		expect(out.result[0]?.result).toEqual({ score: 0 });
		expect(out.result[1]?.result).toEqual({ score: 1 });
	});

	test('throws immediately without retrying when the model returns the wrong number of results', async () => {
		let attempts = 0;
		const model = new FakeModel(BIG_CAPS, (keys) => {
			attempts += 1;
			return [{ _key: keys[0], score: 0 }];
		});
		const delays: number[] = [];

		await expect(
			new BatchLLMRequest(model).executeBatch({
				batch,
				instructions: 'i',
				responseSchema: SCORE_SCHEMA,
				maxRetries: 2,
				sleep: async (ms) => {
					delays.push(ms);
				},
			}),
		).rejects.toThrow('LLM returned 1 results for a batch of 2 items');
		expect(attempts).toBe(1);
		expect(delays).toEqual([]);
	});

	test('throws immediately without retrying when a result is missing for a key', async () => {
		let attempts = 0;
		const model = new FakeModel(BIG_CAPS, (keys) => {
			attempts += 1;
			return keys.map((_, i) => ({ _key: `wrong-${i}`, score: i }));
		});
		const delays: number[] = [];

		await expect(
			new BatchLLMRequest(model).executeBatch({
				batch,
				instructions: 'i',
				responseSchema: SCORE_SCHEMA,
				maxRetries: 2,
				sleep: async (ms) => {
					delays.push(ms);
				},
			}),
		).rejects.toThrow('LLM did not return a result for item');
		expect(attempts).toBe(1);
		expect(delays).toEqual([]);
	});

	test('retries transient 429, 5xx, and network/timeout errors wrapped in error.cause with backoff', async () => {
		const transientErrors: Error[] = [
			new Error('adapter error', { cause: Object.assign(new Error('rate limited'), { status: 429 }) }),
			new Error('adapter error', { cause: Object.assign(new Error('unavailable'), { status: 503 }) }),
			new Error('adapter error', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }),
			new Error('adapter error', {
				cause: Object.assign(new Error('timed out'), { name: 'APIConnectionTimeoutError' }),
			}),
		];

		for (const transientError of transientErrors) {
			let attempts = 0;
			const delays: number[] = [];
			const model = new FakeModel(BIG_CAPS);
			const baseCall = model.call.bind(model);
			model.call = async (input) => {
				attempts += 1;
				if (attempts === 1) {
					throw transientError;
				}
				return baseCall(input);
			};

			const out = await new BatchLLMRequest(model).executeBatch({
				batch,
				instructions: 'rate',
				responseSchema: SCORE_SCHEMA,
				maxRetries: 2,
				sleep: async (ms) => {
					delays.push(ms);
				},
			});

			expect(attempts).toBe(2);
			expect(delays).toHaveLength(1);
			expect(delays[0]).toBeGreaterThan(0);
			expect(delays[0]).toBeLessThanOrEqual(30_000);
			expect(out.result).toHaveLength(2);
		}
	});

	test('throws after exhausting maxRetries attempts on persistent transient errors', async () => {
		let attempts = 0;
		const delays: number[] = [];
		const model = new FakeModel(BIG_CAPS);
		model.call = async () => {
			attempts += 1;
			throw new Error('service unavailable', {
				cause: Object.assign(new Error('503'), { status: 503 }),
			});
		};

		await expect(
			new BatchLLMRequest(model).executeBatch({
				batch,
				instructions: 'rate',
				responseSchema: SCORE_SCHEMA,
				maxRetries: 2,
				sleep: async (ms) => {
					delays.push(ms);
				},
			}),
		).rejects.toThrow('service unavailable');
		expect(attempts).toBe(3);
		expect(delays).toHaveLength(2);
	});

	test('fails immediately without retrying on 4xx permanent errors or malformed JSON', async () => {
		let authAttempts = 0;
		const authDelays: number[] = [];
		const authModel = new FakeModel(BIG_CAPS);
		authModel.call = async () => {
			authAttempts += 1;
			throw new Error('adapter error', { cause: Object.assign(new Error('unauthorized'), { status: 401 }) });
		};

		await expect(
			new BatchLLMRequest(authModel).executeBatch({
				batch,
				instructions: 'rate',
				responseSchema: SCORE_SCHEMA,
				maxRetries: 2,
				sleep: async (ms) => {
					authDelays.push(ms);
				},
			}),
		).rejects.toThrow('adapter error');
		expect(authAttempts).toBe(1);
		expect(authDelays).toEqual([]);

		let jsonAttempts = 0;
		const jsonDelays: number[] = [];
		const jsonModel = new FakeModel(BIG_CAPS);
		jsonModel.call = async () => {
			jsonAttempts += 1;
			return {
				response: '{not valid json',
				usage: { inputTokens: 10, outputTokens: 5, estimated: false },
			};
		};

		await expect(
			new BatchLLMRequest(jsonModel).executeBatch({
				batch,
				instructions: 'rate',
				responseSchema: SCORE_SCHEMA,
				maxRetries: 2,
				sleep: async (ms) => {
					jsonDelays.push(ms);
				},
			}),
		).rejects.toThrow('Failed to parse LLM response as JSON');
		expect(jsonAttempts).toBe(1);
		expect(jsonDelays).toEqual([]);
	});

	test('respects Retry-After <= 30s and fails fast without retrying when Retry-After > 30s', async () => {
		let shortAttempts = 0;
		const shortDelays: number[] = [];
		const shortModel = new FakeModel(BIG_CAPS);
		const baseCall = shortModel.call.bind(shortModel);
		shortModel.call = async (input) => {
			shortAttempts += 1;
			if (shortAttempts === 1) {
				throw new Error('rate limit', {
					cause: Object.assign(new Error('429'), {
						status: 429,
						headers: new Headers({ 'retry-after': '5' }),
					}),
				});
			}
			return baseCall(input);
		};

		const out = await new BatchLLMRequest(shortModel).executeBatch({
			batch,
			instructions: 'rate',
			responseSchema: SCORE_SCHEMA,
			maxRetries: 2,
			sleep: async (ms) => {
				shortDelays.push(ms);
			},
		});
		expect(shortAttempts).toBe(2);
		expect(shortDelays).toEqual([5_000]);
		expect(out.result).toHaveLength(2);

		let longAttempts = 0;
		const longDelays: number[] = [];
		const longModel = new FakeModel(BIG_CAPS);
		longModel.call = async () => {
			longAttempts += 1;
			throw new Error('rate limit', {
				cause: Object.assign(new Error('429'), {
					status: 429,
					headers: new Headers({ 'retry-after': '45' }),
				}),
			});
		};

		await expect(
			new BatchLLMRequest(longModel).executeBatch({
				batch,
				instructions: 'rate',
				responseSchema: SCORE_SCHEMA,
				maxRetries: 2,
				sleep: async (ms) => {
					longDelays.push(ms);
				},
			}),
		).rejects.toThrow('rate limit');
		expect(longAttempts).toBe(1);
		expect(longDelays).toEqual([]);
	});

	test('fails fast when Retry-After HTTP-date exceeds 30s', async () => {
		let attempts = 0;
		const delays: number[] = [];
		const model = new FakeModel(BIG_CAPS);
		const futureDate = new Date(Date.now() + 60_000).toUTCString();
		model.call = async () => {
			attempts += 1;
			throw new Error('rate limit', {
				cause: Object.assign(new Error('429'), {
					status: 429,
					headers: { 'Retry-After': futureDate },
				}),
			});
		};

		await expect(
			new BatchLLMRequest(model).executeBatch({
				batch,
				instructions: 'rate',
				responseSchema: SCORE_SCHEMA,
				maxRetries: 2,
				sleep: async (ms) => {
					delays.push(ms);
				},
			}),
		).rejects.toThrow('rate limit');
		expect(attempts).toBe(1);
		expect(delays).toEqual([]);
	});
});
