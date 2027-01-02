import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Logger } from '@maat-tools/contracts';
import { LocalCache } from '../cache';
import { AnthropicModel } from './anthropic';
import { BatchLLMRequest } from './batch';
import { GoogleModel } from './google';
import { OpenAIModel } from './openai';
import { type JsonArraySchema, type LLMConfig, type LLMModel, LLMProvider, type TokenUsage } from './types';
import { isExternalProvider } from './validation';

export * from './types';

const DEFAULT_MAX_CONCURRENCY = 5;
const DEFAULT_MAX_RETRIES = 3;
const MAX_RECOMMENDED_EXTERNAL_LIMIT = 5;

type BatchItem<TItem> = {
	serialized: string;
	identifier: string;
	originalIndex: number;
	original: TItem;
};

type IndexedResult<TItem, TResult> = {
	originalIndex: number;
	item: TItem;
	result: TResult;
};

const MODEL_BUILDERS: Record<LLMProvider, (config: LLMConfig) => LLMModel> = {
	[LLMProvider.Anthropic]: (config) => {
		if (config.provider !== LLMProvider.Anthropic) {
			throw new Error(`Unsupported LLM provider: ${String(config.provider)}`);
		}
		return new AnthropicModel(config);
	},
	[LLMProvider.OpenAI]: (config) => {
		if (config.provider !== LLMProvider.OpenAI) {
			throw new Error(`Unsupported LLM provider: ${String(config.provider)}`);
		}
		return new OpenAIModel(config);
	},
	[LLMProvider.Google]: (config) => {
		if (config.provider !== LLMProvider.Google) {
			throw new Error(`Unsupported LLM provider: ${String(config.provider)}`);
		}
		return new GoogleModel(config);
	},
	[LLMProvider.OpenAICompatible]: (config) => {
		if (config.provider !== LLMProvider.OpenAICompatible) {
			throw new Error(`Unsupported LLM provider: ${String(config.provider)}`);
		}
		return new OpenAIModel(config);
	},
};

export function buildModelInstance(config: LLMConfig): LLMModel {
	if (!Object.hasOwn(MODEL_BUILDERS, config.provider)) {
		throw new Error(`Unsupported LLM provider: ${String(config.provider)}`);
	}
	return MODEL_BUILDERS[config.provider](config);
}

export abstract class LLMInteractor {
	protected config: LLMConfig;
	protected logger: Logger;
	protected modelInstance: LLMModel;
	private batchRequest: BatchLLMRequest;

	private cache = new LocalCache({ cachePath: 'enrichers' });

	protected abstract id: string;
	protected abstract serializeItem(item: unknown): string;

	public constructor(config: LLMConfig, logger: Logger) {
		this.config = config;
		this.logger = logger;
		this.modelInstance = buildModelInstance(config);
		this.batchRequest = new BatchLLMRequest(this.modelInstance);
		this.warnOnHighExternalLimits();
	}

	protected async evaluateInBatches<TItem, TResult>({
		items,
		instructions,
		responseSchema,
		maxBatchSize,
		useCache = true,
		onTokenUsage,
	}: {
		items: TItem[];
		instructions: string;
		responseSchema: JsonArraySchema;
		maxBatchSize?: number;
		useCache?: boolean;
		onTokenUsage?: (usage: TokenUsage) => void;
	}): Promise<{
		items: {
			item: TItem;
			result: TResult;
		}[];
	}> {
		if (items.length === 0) {
			return { items: [] };
		}

		if (!useCache) {
			const batchItems: BatchItem<TItem>[] = items.map((item, index) => {
				const serialized = this.serializeItem(item);
				return {
					serialized,
					identifier: this.createHash(serialized),
					originalIndex: index,
					original: item,
				};
			});

			const freshEntries = await this.executeBatchesWithPool<TItem, TResult>({
				batchItems,
				instructions,
				responseSchema,
				maxBatchSize,
				useCache: false,
				onTokenUsage,
			});

			const sortedItems = freshEntries
				.sort((a, b) => a.originalIndex - b.originalIndex)
				.map(({ item, result }) => ({ item, result }));

			return { items: sortedItems };
		}

		const cacheFolder = this.id;
		const provider = this.config.provider;
		const model = this.config.model;

		const indexed = await Promise.all(
			items.map(async (item, originalIndex) => {
				const serialized = this.serializeItem(item);
				const cacheKey = this.computeHashForCacheItem({ instructions, serialized, provider, model });
				const cached = await this.cache.readCacheEntry<TResult>(join(cacheFolder, `${cacheKey}.json`));

				return { originalIndex, item, serialized, cacheKey, cached };
			}),
		);

		const hits: IndexedResult<TItem, TResult>[] = [];
		const missedBatchItems: BatchItem<TItem>[] = [];
		const usedKeys = new Set<string>();

		for (const entry of indexed) {
			usedKeys.add(entry.cacheKey);
			if (entry.cached !== null) {
				hits.push({ originalIndex: entry.originalIndex, item: entry.item, result: entry.cached });
			} else {
				missedBatchItems.push({
					serialized: entry.serialized,
					identifier: entry.cacheKey,
					originalIndex: entry.originalIndex,
					original: entry.item,
				});
			}
		}

		const freshEntries =
			missedBatchItems.length > 0
				? await this.executeBatchesWithPool<TItem, TResult>({
						batchItems: missedBatchItems,
						instructions,
						responseSchema,
						maxBatchSize,
						useCache: true,
						onTokenUsage,
					})
				: [];

		await this.cleanUpUnusedCacheEntries(usedKeys, cacheFolder);

		const sortedItems = [...hits, ...freshEntries]
			.sort((a, b) => a.originalIndex - b.originalIndex)
			.map(({ item, result }) => ({ item, result }));

		return { items: sortedItems };
	}

	private async executeBatchesWithPool<TItem, TResult>({
		batchItems,
		instructions,
		responseSchema,
		maxBatchSize,
		useCache,
		onTokenUsage,
	}: {
		batchItems: BatchItem<TItem>[];
		instructions: string;
		responseSchema: JsonArraySchema;
		maxBatchSize?: number;
		useCache: boolean;
		onTokenUsage?: (usage: TokenUsage) => void;
	}): Promise<IndexedResult<TItem, TResult>[]> {
		const budget = this.modelInstance.computeBatchBudget(instructions, responseSchema);
		if (budget.exceededOptimalContext) {
			this.logger.warn(
				`LLMInteractor: fixed prompt exceeds 30% optimal context window for model "${this.config.model}"; falling back to 90% limit (increased risk of reduced quality or hallucinations)`,
			);
		}

		const batches = this.batchRequest.packBatches(batchItems, {
			availableInputTokens: budget.availableInputTokens,
			maxItemsByOutput: budget.maxItemsByOutput,
			maxBatchSize,
		});

		const maxConcurrency = this.config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
		const maxRetries = this.config.maxRetries ?? DEFAULT_MAX_RETRIES;
		const workerCount = Math.min(maxConcurrency, batches.length);
		const results: IndexedResult<TItem, TResult>[] = [];
		const cacheFolder = this.id;

		let nextIndex = 0;
		let hasFailed = false;
		let firstError: unknown = null;

		const runWorker = async (): Promise<void> => {
			while (!hasFailed) {
				const batchIndex = nextIndex;
				if (batchIndex >= batches.length) {
					return;
				}
				nextIndex += 1;

				const batch = batches[batchIndex];
				if (!batch) {
					return;
				}

				try {
					const { result } = await this.batchRequest.executeBatch<BatchItem<TItem>, TResult>({
						batch,
						instructions,
						responseSchema,
						onTokenUsage,
						maxRetries,
					});

					if (useCache) {
						await Promise.all(
							result.map(({ item, result: itemResult }) =>
								this.cache.writeCacheEntry(cacheFolder, `${item.identifier}.json`, itemResult),
							),
						);
					}

					for (const entry of result) {
						results.push({
							originalIndex: entry.item.originalIndex,
							item: entry.item.original,
							result: entry.result,
						});
					}
				} catch (error) {
					if (!hasFailed) {
						hasFailed = true;
						firstError = error;
					}
					return;
				}
			}
		};

		await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

		if (hasFailed) {
			throw firstError;
		}

		return results;
	}

	private warnOnHighExternalLimits(): void {
		if (!isExternalProvider(this.config)) {
			return;
		}

		const exceeded: string[] = [];
		const maxConcurrency = this.config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
		if (maxConcurrency > MAX_RECOMMENDED_EXTERNAL_LIMIT) {
			exceeded.push(`maxConcurrency (${maxConcurrency})`);
		}

		const maxRetries = this.config.maxRetries ?? DEFAULT_MAX_RETRIES;
		if (maxRetries > MAX_RECOMMENDED_EXTERNAL_LIMIT) {
			exceeded.push(`maxRetries (${maxRetries})`);
		}

		if (exceeded.length === 0) {
			return;
		}

		this.logger.warn(
			`LLMInteractor: ${exceeded.join(' and ')} exceed recommended limit (${MAX_RECOMMENDED_EXTERNAL_LIMIT}) for external provider "${this.config.provider}"`,
		);
	}

	private async cleanUpUnusedCacheEntries(usedKeys: Set<string>, dir: string): Promise<void> {
		const cacheFilesForEnricher = await this.cache.getFileList(dir);

		const toDelete = cacheFilesForEnricher.filter((f) => {
			const key = f.split('.json').shift();
			if (!key) {
				return false;
			}

			return !usedKeys.has(key);
		});

		await Promise.all(toDelete.map((f) => this.cache.deleteEntry(join(dir, f))));
	}

	private computeHashForCacheItem({
		instructions,
		serialized,
		provider,
		model,
	}: {
		instructions: string;
		serialized: string;
		provider: string;
		model: string;
	}) {
		return this.createHash(`${instructions}\n${serialized}\n${provider}/${model}`);
	}

	private createHash(input: string): string {
		return createHash('sha256').update(input).digest('hex');
	}
}
