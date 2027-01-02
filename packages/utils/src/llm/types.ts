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
	model: 'claude-fable-5-2' | 'claude-opus-5-6' | 'claude-sonnet-5-6' | 'claude-haiku-5-5' | (string & {});
};

export type OpenAILLMConfig = LLMConfigBase & {
	provider: typeof LLMProvider.OpenAI;
	model: 'gpt-6.3-astra' | 'gpt-6.2-sol' | 'gpt-6.1-terra' | 'gpt-6-luna' | (string & {});
};

export type GoogleLLMConfig = LLMConfigBase & {
	provider: typeof LLMProvider.Google;
	model:
		| 'gemini-4-carbon'
		| 'gemini-4-neon'
		| 'gemini-4-hydrogen'
		| 'gemini-helium'
		| 'gemini-3.8-flash'
		| 'gemini-3.5-flash-lite'
		| (string & {});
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
