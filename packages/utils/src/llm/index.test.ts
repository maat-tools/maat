import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { LOGGER_BRAND, type Logger, type TokenUsage } from '@maat-tools/contracts';
import { LLMInteractor } from '.';
import { BaseLLMModel } from './base';
import { BatchLLMRequest } from './batch';
import type { JsonArraySchema, LLMConfig, LLMInput, LLMModel, LLMOutput, ModelCapabilities } from './types';

function createLogger(): Logger & { warnings: string[] } {
	const warnings: string[] = [];
	return {
		[LOGGER_BRAND]: true,
		warnings,
		warn(message: string) {
			warnings.push(message);
		},
	};
}

const SCORE_SCHEMA: JsonArraySchema = {
	type: 'array',
	items: {
		type: 'object',
		properties: { score: { type: 'number' } },
	},
};

type FakeItem = { id: number; payload: string };
type FakeResult = { score: number };

class FakeModel extends BaseLLMModel implements LLMModel {
	public calls: LLMInput[] = [];
	protected modelCapabilities: ModelCapabilities;

	public constructor(caps: ModelCapabilities) {
		super();
		this.modelCapabilities = caps;
	}

	public getCapabilities(): ModelCapabilities {
		return this.modelCapabilities;
	}

	public async call(input: LLMInput): Promise<LLMOutput> {
		this.calls.push(input);
		const keys = [...(input.context ?? '').matchAll(/--- Item \d+ \(key: ([^)]+)\) ---/g)].map((m) => m[1] as string);
		const results = keys.map((k, i) => ({ _key: k, score: i }));
		return {
			response: JSON.stringify(results),
			usage: { inputTokens: keys.length * 10, outputTokens: keys.length * 5, estimated: false },
		};
	}
}

class TestInteractor extends LLMInteractor {
	protected id: string;

	public constructor(
		model: LLMModel,
		id: string,
		options?: {
			config?: LLMConfig;
			logger?: Logger;
		},
	) {
		super(
			options?.config ?? {
				provider: 'google',
				model: 'gemini-3-5-flash',
				apiKey: 'test-key',
				maxInputTokens: 10_000,
				maxOutputTokens: 10_000,
			},
			options?.logger ?? createLogger(),
		);
		this.id = id;
		this.modelInstance = model;
		(this as unknown as { batchRequest: BatchLLMRequest }).batchRequest = new BatchLLMRequest(model);
	}

	protected serializeItem(item: FakeItem): string {
		return `id:${item.id}|${item.payload}`;
	}

	public run(
		items: FakeItem[],
		options?: { useCache?: boolean; onTokenUsage?: (usage: TokenUsage) => void; maxBatchSize?: number },
	) {
		return this.evaluateInBatches<FakeItem, FakeResult>({
			items,
			instructions: 'Rate.',
			responseSchema: SCORE_SCHEMA,
			useCache: options?.useCache,
			onTokenUsage: options?.onTokenUsage,
			maxBatchSize: options?.maxBatchSize,
		});
	}
}

const BIG_CAPS: ModelCapabilities = { maxInputTokens: 10_000, maxOutputTokens: 10_000 };

// The interactor's LocalCache writes under the working tree. Track ids and clean both the
// current (double-nested) and a future single-nested layout so cleanup survives a path fix.
const ids: string[] = [];
function nextId(): string {
	const id = `enr-${Math.floor(Math.random() * 1_000_000_000)}`;
	ids.push(id);
	return id;
}
afterEach(() => {
	const base = join(process.cwd(), '.maat', 'cache', 'enrichers');
	for (const id of ids.splice(0)) {
		rmSync(join(base, 'enrichers', id), { recursive: true, force: true });
		rmSync(join(base, id), { recursive: true, force: true });
	}
});

describe('LLMInteractor.evaluateInBatches', () => {
	test('returns an empty result without invoking onTokenUsage for empty input', async () => {
		const usages: TokenUsage[] = [];
		const interactor = new TestInteractor(new FakeModel(BIG_CAPS), nextId());
		const { items } = await interactor.run([], { onTokenUsage: (usage) => usages.push(usage) });
		expect(items).toEqual([]);
		expect(usages).toEqual([]);
	});

	test('returns a result for a single (index-0) cache-missed item', async () => {
		const interactor = new TestInteractor(new FakeModel(BIG_CAPS), nextId());
		const { items } = await interactor.run([{ id: 0, payload: 'x' }]);
		expect(items).toHaveLength(1);
		expect(items[0]?.result.score).toBe(0);
	});

	test('returns the original item reference, without injected internal fields', async () => {
		const item: FakeItem = { id: 0, payload: 'a' };
		const interactor = new TestInteractor(new FakeModel(BIG_CAPS), nextId());
		const { items } = await interactor.run([item]);
		expect(items[0]?.item).toBe(item);
		expect(items[0]?.item).not.toHaveProperty('serialized');
		expect(items[0]?.item).not.toHaveProperty('identifier');
	});

	test('preserves item order when work splits across multiple batches', async () => {
		// Tight output budget -> ~2 items per batch, so 6 items span multiple LLM calls.
		const model = new FakeModel({ maxInputTokens: 10_000, maxOutputTokens: 40 });
		const interactor = new TestInteractor(model, nextId());
		const input = Array.from({ length: 6 }, (_, i) => ({ id: i, payload: 'p' }));
		const { items } = await interactor.run(input);

		expect(model.calls.length).toBeGreaterThan(1);
		expect(items).toHaveLength(6);
		input.forEach((it, i) => {
			expect(items[i]?.item.id).toBe(it.id);
		});
	});

	test('keeps distinct items in place even when others share a serialization', async () => {
		const a: FakeItem = { id: 0, payload: 'dup' };
		const b: FakeItem = { id: 0, payload: 'dup' }; // genuinely identical content -> same hash as `a`
		const c: FakeItem = { id: 1, payload: 'middle' }; // distinct, sits between them
		const interactor = new TestInteractor(new FakeModel(BIG_CAPS), nextId());
		const { items } = await interactor.run([a, c, b]);

		// correct: [a, c, b] -> [0, 1, 0]   bug: c is displaced to the end -> [0, 0, 1]
		expect(items.map((r) => r.item.id)).toEqual([0, 1, 0]);
	});

	test('serves a second run entirely from cache and does not invoke onTokenUsage', async () => {
		const id = nextId();
		const input = [
			{ id: 0, payload: 'a' },
			{ id: 1, payload: 'b' },
			{ id: 2, payload: 'c' },
		];

		const usages1: TokenUsage[] = [];
		const model1 = new FakeModel(BIG_CAPS);
		const fresh = await new TestInteractor(model1, id).run(input, { onTokenUsage: (usage) => usages1.push(usage) });
		expect(model1.calls.length).toBe(1);
		expect(fresh.items).toHaveLength(3);
		expect(usages1).toEqual([{ inputTokens: 30, outputTokens: 15, estimated: false }]);

		const usages2: TokenUsage[] = [];
		const model2 = new FakeModel(BIG_CAPS);
		const cached = await new TestInteractor(model2, id).run(input, { onTokenUsage: (usage) => usages2.push(usage) });
		expect(model2.calls.length).toBe(0);
		expect(cached.items).toHaveLength(3);
		expect(usages2).toEqual([]);
	});

	test('useCache: false bypasses cache and invokes onTokenUsage per API call', async () => {
		const id = nextId();
		const input = [
			{ id: 0, payload: 'a' },
			{ id: 1, payload: 'b' },
		];

		const model1 = new FakeModel(BIG_CAPS);
		await new TestInteractor(model1, id).run(input);
		expect(model1.calls.length).toBe(1);

		const usages: TokenUsage[] = [];
		const model2 = new FakeModel(BIG_CAPS);
		const noCache = await new TestInteractor(model2, id).run(input, {
			useCache: false,
			onTokenUsage: (usage) => usages.push(usage),
		});
		expect(model2.calls.length).toBe(1);
		expect(noCache.items).toHaveLength(2);
		expect(usages).toEqual([{ inputTokens: 20, outputTokens: 10, estimated: false }]);
	});

	test('useCache: false preserves item order', async () => {
		const model = new FakeModel({ maxInputTokens: 10_000, maxOutputTokens: 40 });
		const interactor = new TestInteractor(model, nextId());
		const input = Array.from({ length: 6 }, (_, i) => ({ id: i, payload: 'p' }));
		const { items } = await interactor.run(input, { useCache: false });

		expect(items).toHaveLength(6);
		input.forEach((it, i) => {
			expect(items[i]?.item.id).toBe(it.id);
		});
	});

	test('bounds concurrent batch calls to maxConcurrency and returns results in original order', async () => {
		let inFlight = 0;
		let peakInFlight = 0;
		const model = new FakeModel(BIG_CAPS);
		model.call = async (input) => {
			inFlight += 1;
			peakInFlight = Math.max(peakInFlight, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 15));
			inFlight -= 1;

			const context = input.context ?? '';
			const idMatch = /id:(\d+)\|/.exec(context);
			const score = idMatch ? Number(idMatch[1]) : -1;
			return {
				response: JSON.stringify([{ _key: 'k0', score }]),
				usage: { inputTokens: 10, outputTokens: 5, estimated: false },
			};
		};

		const interactor = new TestInteractor(model, nextId(), {
			config: {
				provider: 'google',
				model: 'gemini-3-5-flash',
				apiKey: 'test-key',
				maxInputTokens: 10_000,
				maxOutputTokens: 10_000,
				maxConcurrency: 3,
			},
		});

		const input = Array.from({ length: 10 }, (_, i) => ({ id: i, payload: `item-${i}` }));
		const { items } = await interactor.run(input, { maxBatchSize: 1, useCache: false });

		expect(peakInFlight).toBe(3);
		expect(items.map((entry) => entry.item.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
		expect(items.map((entry) => entry.result.score)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
	});

	test('persists successful in-flight batches to cache, stops queued batches, skips cleanup, and throws on failure', async () => {
		const id = nextId();
		const seedModel = new FakeModel(BIG_CAPS);
		await new TestInteractor(seedModel, id).run([{ id: 99, payload: 'stale-entry' }]);

		const cacheDir = join(process.cwd(), '.maat', 'cache', 'enrichers', id);
		const staleFilesBefore = readdirSync(cacheDir);
		expect(staleFilesBefore).toHaveLength(1);

		let releaseBatch1!: () => void;
		const batch1Gate = new Promise<void>((resolve) => {
			releaseBatch1 = resolve;
		});
		let batch1Started!: () => void;
		const batch1StartedPromise = new Promise<void>((resolve) => {
			batch1Started = resolve;
		});

		const startedIds: number[] = [];
		const model = new FakeModel(BIG_CAPS);
		model.call = async (input) => {
			const idMatch = /id:(\d+)\|/.exec(input.context ?? '');
			const itemId = idMatch ? Number(idMatch[1]) : -1;
			startedIds.push(itemId);

			if (itemId === 0) {
				await batch1StartedPromise;
				throw new Error('fatal auth failure', {
					cause: Object.assign(new Error('unauthorized'), { status: 401 }),
				});
			}

			if (itemId === 1) {
				batch1Started();
				await batch1Gate;
			}

			return {
				response: JSON.stringify([{ _key: 'k0', score: itemId * 10 }]),
				usage: { inputTokens: 10, outputTokens: 5, estimated: false },
			};
		};

		const interactor = new TestInteractor(model, id, {
			config: {
				provider: 'google',
				model: 'gemini-3-5-flash',
				apiKey: 'test-key',
				maxInputTokens: 10_000,
				maxOutputTokens: 10_000,
				maxConcurrency: 2,
				maxRetries: 0,
			},
		});

		const input = [
			{ id: 0, payload: 'fail' },
			{ id: 1, payload: 'in-flight-ok' },
			{ id: 2, payload: 'queued-a' },
			{ id: 3, payload: 'queued-b' },
		];

		const runPromise = interactor.run(input, { maxBatchSize: 1 });
		await batch1StartedPromise;
		await new Promise((resolve) => setTimeout(resolve, 20));
		releaseBatch1();

		await expect(runPromise).rejects.toThrow('fatal auth failure');

		expect(startedIds).toEqual([0, 1]);

		const staleFile = staleFilesBefore[0];
		if (!staleFile) {
			throw new Error('Expected stale cache file');
		}
		const filesAfterFailure = readdirSync(cacheDir);
		expect(filesAfterFailure).toContain(staleFile);
		expect(filesAfterFailure).toHaveLength(2);

		const replayModel = new FakeModel(BIG_CAPS);
		const cachedRun = await new TestInteractor(replayModel, id).run([{ id: 1, payload: 'in-flight-ok' }]);
		expect(replayModel.calls).toHaveLength(0);
		expect(cachedRun.items[0]?.result).toEqual({ score: 10 });
	});

	test('emits logger.warn for high concurrency or retries on external providers, but not on local hosts', () => {
		const externalLogger = createLogger();
		new TestInteractor(new FakeModel(BIG_CAPS), nextId(), {
			config: {
				provider: 'openai',
				model: 'gpt-5-4',
				apiKey: 'test-key',
				maxInputTokens: 10_000,
				maxOutputTokens: 10_000,
				maxConcurrency: 6,
				maxRetries: 6,
			},
			logger: externalLogger,
		});
		expect(externalLogger.warnings).toHaveLength(1);
		expect(externalLogger.warnings[0]).toContain('maxConcurrency (6)');
		expect(externalLogger.warnings[0]).toContain('maxRetries (6)');

		const remoteCompatibleLogger = createLogger();
		new TestInteractor(new FakeModel(BIG_CAPS), nextId(), {
			config: {
				provider: 'openai-compatible',
				model: 'deepseek-chat',
				baseUrl: 'https://api.deepseek.com/v1',
				apiKey: 'secret',
				maxInputTokens: 10_000,
				maxOutputTokens: 10_000,
				maxConcurrency: 8,
			},
			logger: remoteCompatibleLogger,
		});
		expect(remoteCompatibleLogger.warnings.length).toBeGreaterThanOrEqual(1);

		const localLogger = createLogger();
		new TestInteractor(new FakeModel(BIG_CAPS), nextId(), {
			config: {
				provider: 'openai-compatible',
				model: 'llama3',
				baseUrl: 'http://localhost:11434/v1',
				maxInputTokens: 10_000,
				maxOutputTokens: 10_000,
				maxConcurrency: 10,
				maxRetries: 10,
			},
			logger: localLogger,
		});
		expect(localLogger.warnings).toEqual([]);
	});

	test('emits logger.warn when computeBatchBudget falls back from 30% to 90% context limit', async () => {
		const logger = createLogger();
		const smallModel = new FakeModel({ maxInputTokens: 100, maxOutputTokens: 1000 });
		const interactor = new TestInteractor(smallModel, nextId(), { logger });

		const { items } = await interactor.run([{ id: 0, payload: 'short' }], { useCache: false });

		expect(items).toHaveLength(1);
		expect(logger.warnings.length).toBe(1);
	});

	test('validates maxBatchSize only when packing batches, not for empty input', async () => {
		const interactor = new TestInteractor(new FakeModel(BIG_CAPS), nextId());

		const empty = await interactor.run([], { maxBatchSize: 0 });
		expect(empty.items).toEqual([]);

		await expect(interactor.run([{ id: 0, payload: 'a' }], { maxBatchSize: 0, useCache: false })).rejects.toThrow(
			'maxBatchSize',
		);
	});
});
