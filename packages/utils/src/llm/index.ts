import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { LocalCache } from '../cache';
import { AnthropicModel } from './anthropic';
import { BatchLLMRequest } from './batch';
import { GoogleModel } from './google';
import { OpenAIModel } from './openai';
import { type JsonArraySchema, type LLMConfig, type LLMModel, LLMProvider, type TokenUsage } from './types';

export * from './types';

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
	protected modelInstance: LLMModel;
	private batchRequest: BatchLLMRequest;

	private cache = new LocalCache({ cachePath: 'enrichers' });

	protected abstract id: string;
	protected abstract serializeItem(item: unknown): string;

	public constructor(config: LLMConfig) {
		this.config = config;
		this.modelInstance = buildModelInstance(config);
		this.batchRequest = new BatchLLMRequest(this.modelInstance);
	}

	protected async batchedInteract<TItem, TResult>({
		items,
		instructions,
		responseSchema,
		options,
	}: {
		items: TItem[];
		instructions: string;
		responseSchema: JsonArraySchema;
		options?: { useCache?: boolean; onTokenUsage?: (usage: TokenUsage) => void };
	}): Promise<{
		items: {
			item: TItem;
			result: TResult;
		}[];
	}> {
		if (items.length === 0) {
			return { items: [] };
		}

		const useCache = options?.useCache ?? true;
		const onTokenUsage = options?.onTokenUsage;

		if (!useCache) {
			const budget = this.modelInstance.computeBatchBudget(instructions, responseSchema);
			const itemsForBatching = items.map((item, index) => ({
				serialized: this.serializeItem(item),
				identifier: this.createHash(this.serializeItem(item)),
				orderingHash: this.createHash(String(index)),
				originalIndex: index,
				original: item,
			}));
			const batches = this.batchRequest.packBatchesBasedOnModelCapacity(itemsForBatching, budget);

			const batchResults = await Promise.all(
				batches.map(async (batch) =>
					this.batchRequest.executeBatch<
						{ serialized: string; identifier: string; orderingHash: string; originalIndex: number; original: TItem },
						TResult
					>({
						batch,
						orderingHashes: batch.map((item) => item.orderingHash),
						instructions,
						responseSchema,
						onTokenUsage,
					}),
				),
			);

			const flatResults = batchResults.flatMap((r) => r.result);

			const sortedItems = flatResults
				.sort((a, b) => a.item.originalIndex - b.item.originalIndex)
				.map(({ item, result }) => ({ item: item.original, result }));

			return { items: sortedItems };
		}

		const CACHE_FOLDER = this.id;
		const provider = this.config.provider;
		const model = this.config.model;

		const indexed = await Promise.all(
			items.map(async (item, originalIndex) => {
				const serialized = this.serializeItem(item);
				const cacheKey = this.computeHashForCacheItem({ instructions, serialized, provider, model });
				const cached = await this.cache.readCacheEntry<TResult>(join(CACHE_FOLDER, `${cacheKey}.json`));

				return { originalIndex, item, serialized, cacheKey, cached };
			}),
		);

		const hits = indexed.filter((e) => e.cached !== null);
		const missedItems = indexed.filter((e) => e.cached === null);

		const usedKeys = new Set([...hits.map((h) => h.cacheKey)]);

		const freshEntries: { originalIndex: number; item: TItem; result: TResult }[] = [];

		if (missedItems.length > 0) {
			const budget = this.modelInstance.computeBatchBudget(instructions, responseSchema);
			const itemsForBatching = missedItems.map((e) => ({
				serialized: e.serialized,
				identifier: e.cacheKey,
				orderingHash: this.createHash(String(e.originalIndex)),
				originalIndex: e.originalIndex,
				original: e.item,
			}));
			const batches = this.batchRequest.packBatchesBasedOnModelCapacity(itemsForBatching, budget);

			const batchResults = await Promise.all(
				batches.map(async (batch) =>
					this.batchRequest.executeBatch<
						{ serialized: string; identifier: string; orderingHash: string; originalIndex: number; original: TItem },
						TResult
					>({
						batch,
						orderingHashes: batch.map((item) => item.orderingHash),
						instructions,
						responseSchema,
						onTokenUsage,
					}),
				),
			);

			const flatResults = batchResults.flatMap((r) => r.result);

			await Promise.all(
				flatResults.map(({ item, result }) =>
					this.cache.writeCacheEntry(CACHE_FOLDER, `${item.identifier}.json`, result),
				),
			);

			flatResults.forEach(({ item, result }) => {
				freshEntries.push({ originalIndex: item.originalIndex, item: item.original, result });
				usedKeys.add(item.identifier);
			});
		}

		await this.cleanUpUnusedCacheEntries(usedKeys, CACHE_FOLDER);

		const sortedItems = [
			...hits.map(({ originalIndex, item, cached }) => ({ originalIndex, item, result: cached as TResult })),
			...freshEntries,
		]
			.sort((a, b) => a.originalIndex - b.originalIndex)
			.map(({ item, result }) => ({ item, result }));

		return { items: sortedItems };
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
