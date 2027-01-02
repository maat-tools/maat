import type { TokenUsage } from '@maat-tools/contracts';

export type { TokenUsage };

export const LLMProvider = {
	Anthropic: 'anthropic',
	OpenAI: 'openai',
	Google: 'google',
	OpenAICompatible: 'openai-compatible',
} as const;

export type LLMProvider = (typeof LLMProvider)[keyof typeof LLMProvider];

type LLMConfigBase = {
	maxInputTokens: number;
	maxOutputTokens: number;
	timeoutMs?: number;
	apiKey?: string;
	maxRetries?: number;
	maxConcurrency?: number;
};

export type AnthropicLLMConfig = LLMConfigBase & {
	provider: typeof LLMProvider.Anthropic;
	model: 'claude-sonnet-4-6' | 'claude-opus-4-6' | 'claude-haiku-4-5' | (string & {});
};

export type OpenAILLMConfig = LLMConfigBase & {
	provider: typeof LLMProvider.OpenAI;
	model: 'gpt-5-4' | 'gpt-5-5' | (string & {});
};

export type GoogleLLMConfig = LLMConfigBase & {
	provider: typeof LLMProvider.Google;
	model: 'gemini-3-5-flash' | 'gemini-3-1-pro-preview' | (string & {});
};

export type OpenAICompatibleLLMConfig = LLMConfigBase & {
	provider: typeof LLMProvider.OpenAICompatible;
	baseUrl: string;
	model: string;
	structuredOutputs?: boolean;
};

export type LLMConfig = AnthropicLLMConfig | OpenAILLMConfig | GoogleLLMConfig | OpenAICompatibleLLMConfig;

type LLMInputBase = {
	prompt: string;
	context?: string;
	extraParams?: Record<string, unknown>;
};

export type LLMInput =
	| (LLMInputBase & { responseFormat?: 'text'; responseSchema?: never })
	| (LLMInputBase & { responseFormat: 'json'; responseSchema: Record<string, unknown> });

export type LLMOutput = {
	response: string;
	usage: TokenUsage;
};

export type ModelCapabilities = {
	maxInputTokens: number;
	maxOutputTokens: number;
};

export type JsonSchema = {
	type: string;
	properties?: Record<string, JsonSchema>;
	items?: JsonSchema;
};

export type JsonArraySchema = JsonSchema & { type: 'array'; items: JsonSchema };

export interface LLMModel {
	call(input: LLMInput): Promise<LLMOutput>;
	getCapabilities(): ModelCapabilities;
	isWithinTokenLimit(prompt: string): boolean;
	calculatePromptSize(prompt: string): number;
	computeBatchBudget(
		instructions: string,
		responseSchema: JsonArraySchema,
	): { availableInputTokens: number; maxItemsByOutput: number; exceededOptimalContext: boolean };
}
