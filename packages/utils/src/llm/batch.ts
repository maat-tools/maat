import { KEY_INSTRUCTIONS_SUFFIX } from './base';
import type { JsonArraySchema, LLMInput, LLMModel, LLMOutput, TokenUsage } from './types';
import { assertPositiveInteger } from './validation';

const DEFAULT_MAX_BATCH_SIZE = 20;
const DEFAULT_MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

const RETRYABLE_ERROR_CODES = new Set([
	'ETIMEDOUT',
	'ECONNRESET',
	'ECONNREFUSED',
	'ENOTFOUND',
	'EAI_AGAIN',
	'UND_ERR_CONNECT_TIMEOUT',
	'UND_ERR_HEADERS_TIMEOUT',
]);

const RETRYABLE_ERROR_NAMES = new Set(['AbortError', 'APIConnectionTimeoutError', 'APIConnectionError']);

function formatBatchItem(serialized: string, index: number): string {
	return `--- Item ${index + 1} (key: k${index}) ---\n${serialized}`;
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function hasHeaderGetter(
	value: Record<string, unknown>,
): value is { get: (name: string) => string | null | undefined } {
	return typeof value.get === 'function';
}

function walkErrorChain(error: unknown): unknown[] {
	const chain: unknown[] = [];
	const visited = new Set<unknown>();
	let current: unknown = error;

	while (current !== undefined && current !== null && !visited.has(current)) {
		visited.add(current);
		chain.push(current);
		if (!isObjectRecord(current) || !('cause' in current)) {
			break;
		}
		current = current.cause;
	}

	return chain;
}

function isRetryableStatus(status: unknown): boolean {
	return typeof status === 'number' && (status === 429 || (status >= 500 && status <= 599));
}

function isRetryableNode(node: unknown): boolean {
	if (!isObjectRecord(node)) {
		return false;
	}

	if (isRetryableStatus(node.status) || isRetryableStatus(node.statusCode)) {
		return true;
	}

	if (typeof node.code === 'string' && RETRYABLE_ERROR_CODES.has(node.code)) {
		return true;
	}

	if (typeof node.name === 'string' && RETRYABLE_ERROR_NAMES.has(node.name)) {
		return true;
	}

	if (typeof node.constructor === 'function' && RETRYABLE_ERROR_NAMES.has(node.constructor.name)) {
		return true;
	}

	return false;
}

function readRetryAfterHeader(headers: unknown): string | null {
	if (!isObjectRecord(headers)) {
		return null;
	}

	if (hasHeaderGetter(headers)) {
		const value = headers.get('retry-after');
		return typeof value === 'string' ? value : null;
	}

	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() !== 'retry-after') {
			continue;
		}
		if (typeof value === 'string') {
			return value;
		}
		if (Array.isArray(value) && typeof value[0] === 'string') {
			return value[0];
		}
	}

	return null;
}

function extractRetryAfterHeader(error: unknown): string | null {
	for (const node of walkErrorChain(error)) {
		if (!isObjectRecord(node)) {
			continue;
		}

		const direct = readRetryAfterHeader(node.headers);
		if (direct !== null) {
			return direct;
		}

		if (isObjectRecord(node.response)) {
			const nested = readRetryAfterHeader(node.response.headers);
			if (nested !== null) {
				return nested;
			}
		}
	}

	return null;
}

function parseRetryAfterMs(rawValue: string): number | null {
	const trimmed = rawValue.trim();
	if (trimmed.length === 0) {
		return null;
	}

	const numericSeconds = Number(trimmed);
	if (Number.isFinite(numericSeconds)) {
		return Math.max(0, Math.ceil(numericSeconds * 1000));
	}

	const parsedDate = Date.parse(trimmed);
	if (!Number.isNaN(parsedDate)) {
		return Math.max(0, parsedDate - Date.now());
	}

	return null;
}

function computeBackoffDelayMs(attempt: number): number {
	const baseDelay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt);
	return Math.min(MAX_BACKOFF_MS, Math.round(baseDelay * (0.5 + Math.random() * 0.5)));
}

function resolveRetryDelayMs(error: unknown, attempt: number): number | null {
	if (!walkErrorChain(error).some(isRetryableNode)) {
		return null;
	}

	const rawHeader = extractRetryAfterHeader(error);
	if (rawHeader !== null) {
		const retryAfterMs = parseRetryAfterMs(rawHeader);
		if (retryAfterMs !== null) {
			return retryAfterMs > MAX_BACKOFF_MS ? null : retryAfterMs;
		}
	}

	return computeBackoffDelayMs(attempt);
}

export class BatchLLMRequest {
	public constructor(private modelInstance: LLMModel) {}

	public packBatches<TItem>(
		items: (TItem & { serialized: string; identifier: string })[],
		budget: { availableInputTokens: number; maxItemsByOutput: number; maxBatchSize?: number },
	): (TItem & { serialized: string; identifier: string })[][] {
		const maxBatchSize = budget.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
		assertPositiveInteger(maxBatchSize, 'maxBatchSize');

		const effectiveMaxItems = Math.min(budget.maxItemsByOutput, maxBatchSize);
		const batches: (TItem & { serialized: string; identifier: string })[][] = [];
		let current: (TItem & { serialized: string; identifier: string })[] = [];
		let usedTokens = 0;

		for (const item of items) {
			const itemIndex = current.length;
			const separator = itemIndex > 0 ? '\n\n' : '';
			const itemTokens = this.modelInstance.calculatePromptSize(
				`${separator}${formatBatchItem(item.serialized, itemIndex)}`,
			);
			const wouldExceedInput = current.length > 0 && usedTokens + itemTokens > budget.availableInputTokens;
			const wouldExceedOutput = current.length >= effectiveMaxItems;

			if (wouldExceedInput || wouldExceedOutput) {
				batches.push(current);
				current = [item];
				usedTokens = this.modelInstance.calculatePromptSize(formatBatchItem(item.serialized, 0));
			} else {
				current.push(item);
				usedTokens += itemTokens;
			}
		}

		if (current.length > 0) {
			batches.push(current);
		}

		return batches;
	}

	public async executeBatch<TItem, TResult>({
		batch,
		instructions,
		responseSchema,
		onTokenUsage,
		maxRetries = DEFAULT_MAX_RETRIES,
		sleep = defaultSleep,
	}: {
		batch: (TItem & { serialized: string; identifier: string })[];
		instructions: string;
		responseSchema: JsonArraySchema;
		onTokenUsage?: (usage: TokenUsage) => void;
		maxRetries?: number;
		sleep?: (ms: number) => Promise<void>;
	}): Promise<{ result: { item: TItem; result: TResult }[]; usage: TokenUsage }> {
		const keys = batch.map((_, index) => `k${index}`);
		const keyInstructions = `${instructions}${KEY_INSTRUCTIONS_SUFFIX}`;
		const wrappedSchema = {
			...responseSchema,
			items: {
				...responseSchema.items,
				properties: { _key: { type: 'string' }, ...(responseSchema.items.properties ?? {}) },
			},
		};
		const context = batch.map((item, i) => formatBatchItem(item.serialized, i)).join('\n\n');

		const { response, usage } = await this.callWithRetry({
			input: {
				prompt: keyInstructions,
				context,
				responseFormat: 'json',
				responseSchema: wrappedSchema,
			},
			maxRetries,
			sleep,
		});

		onTokenUsage?.(usage);

		let results = [];

		try {
			results = JSON.parse(response) as (TResult & { _key: string })[];
		} catch (e) {
			throw new Error(`Failed to parse LLM response as JSON: ${e}\nResponse was: ${response}`);
		}

		if (results.length !== batch.length) {
			throw new Error(`LLM returned ${results.length} results for a batch of ${batch.length} items`);
		}

		const byKey = new Map(results.map((r) => [r._key, r]));

		return {
			result: batch.map((item, i) => {
				const key = keys[i];
				if (!key) {
					throw new Error('Key is undefined — this is a bug in executeBatch');
				}

				const entry = byKey.get(key);
				if (!entry) {
					throw new Error(`LLM did not return a result for item ${i + 1} (key: ${key})`);
				}

				const { _key: _, ...result } = entry;

				return { item, result: result as unknown as TResult };
			}),
			usage,
		};
	}

	private async callWithRetry({
		input,
		maxRetries,
		sleep,
	}: {
		input: LLMInput;
		maxRetries: number;
		sleep: (ms: number) => Promise<void>;
	}): Promise<LLMOutput> {
		for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
			try {
				return await this.modelInstance.call(input);
			} catch (error) {
				if (attempt >= maxRetries) {
					throw error;
				}
				const delayMs = resolveRetryDelayMs(error, attempt);
				if (delayMs === null) {
					throw error;
				}
				await sleep(delayMs);
			}
		}

		throw new Error('Retry loop exited unexpectedly');
	}
}
