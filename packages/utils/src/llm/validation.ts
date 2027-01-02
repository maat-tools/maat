import type { LLMConfig, OpenAICompatibleLLMConfig } from './types';

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function assertPositiveInteger(value: number, fieldName: string): void {
	if (!Number.isInteger(value) || value < 1) {
		throw new Error(`${fieldName} must be a positive integer, received ${String(value)}`);
	}
}

export function validateBaseLLMConfig(config: LLMConfig): void {
	assertPositiveInteger(config.maxInputTokens, 'maxInputTokens');
	assertPositiveInteger(config.maxOutputTokens, 'maxOutputTokens');

	if (config.model.trim().length === 0) {
		throw new Error('LLM model must be a non-empty string');
	}
}

export function isLocalHostname(hostname: string): boolean {
	return LOCAL_HOSTNAMES.has(hostname.toLowerCase());
}

export function resolveOpenAICompatibleApiKey(config: OpenAICompatibleLLMConfig): string {
	const rawBaseUrl = config.baseUrl.trim();
	if (rawBaseUrl.length === 0) {
		throw new Error('baseUrl must be a non-empty URL for openai-compatible provider');
	}

	let parsedUrl: URL;
	try {
		parsedUrl = new URL(rawBaseUrl);
	} catch {
		throw new Error(`Invalid baseUrl for openai-compatible provider: ${config.baseUrl}`);
	}

	const apiKey = config.apiKey?.trim() ?? '';
	if (apiKey.length > 0) {
		return apiKey;
	}

	if (isLocalHostname(parsedUrl.hostname)) {
		return 'not-needed';
	}

	throw new Error(`apiKey is required for non-local openai-compatible baseUrl: ${config.baseUrl}`);
}
