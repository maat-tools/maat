import OpenAI from 'openai';
import { BaseLLMModel } from './base';
import {
	type LLMInput,
	type LLMModel,
	type LLMOutput,
	LLMProvider,
	type ModelCapabilities,
	type OpenAICompatibleLLMConfig,
	type OpenAILLMConfig,
	type TokenUsage,
} from './types';
import { resolveOpenAICompatibleApiKey, validateBaseLLMConfig } from './validation';

const DEFAULT_TIMEOUT_MS = 60_000;

type SupportedOpenAIConfig = OpenAILLMConfig | OpenAICompatibleLLMConfig;

function createOpenAIClient(config: SupportedOpenAIConfig): OpenAI {
	if (config.provider === LLMProvider.OpenAICompatible) {
		const apiKey = resolveOpenAICompatibleApiKey(config);
		return new OpenAI({ apiKey, baseURL: config.baseUrl, maxRetries: 0 });
	}

	return new OpenAI({ apiKey: config.apiKey, maxRetries: 0 });
}

export class OpenAIModel extends BaseLLMModel implements LLMModel {
	protected override modelCapabilities: ModelCapabilities;
	private readonly config: SupportedOpenAIConfig;
	private readonly client: OpenAI;
	private readonly structuredOutputs: boolean;

	public constructor(config: SupportedOpenAIConfig) {
		super();
		validateBaseLLMConfig(config);
		this.config = config;
		this.modelCapabilities = {
			maxInputTokens: config.maxInputTokens,
			maxOutputTokens: config.maxOutputTokens,
		};
		this.structuredOutputs =
			config.provider === LLMProvider.OpenAICompatible ? (config.structuredOutputs ?? true) : true;
		this.client = createOpenAIClient(config);
	}

	public async call(input: LLMInput): Promise<LLMOutput> {
		const { prompt } = this.sanitize(input);
		const useSchema = input.responseFormat === 'json' && input.responseSchema !== undefined && this.structuredOutputs;
		const responseFormat = this.buildResponseFormat(input);

		try {
			const result = await this.client.chat.completions.create(
				{
					model: this.config.model,
					messages: [
						{ role: 'system', content: this.buildSystemPrompt(input) },
						{ role: 'user', content: prompt },
					],
					...(responseFormat ? { response_format: responseFormat } : {}),
				},
				{ timeout: this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS },
			);

			const rawText = result.choices[0]?.message.content ?? '';
			const response = useSchema ? this.unwrapStructuredOutput(rawText) : rawText;

			return {
				response,
				usage: this.extractUsage({ usage: result.usage, prompt, text: response }),
			};
		} catch (e) {
			throw new Error(`Error calling OpenAI model ${this.config.model}: ${e}`, { cause: e });
		}
	}

	public getCapabilities(): ModelCapabilities {
		return this.modelCapabilities;
	}

	private extractUsage({
		usage,
		prompt,
		text,
	}: {
		usage: OpenAI.CompletionUsage | undefined;
		prompt: string;
		text: string;
	}): TokenUsage {
		if (!usage || typeof usage.prompt_tokens !== 'number' || typeof usage.completion_tokens !== 'number') {
			return {
				inputTokens: this.calculatePromptSize(prompt),
				outputTokens: this.calculatePromptSize(text),
				estimated: true,
			};
		}

		return {
			inputTokens: usage.prompt_tokens,
			outputTokens: usage.completion_tokens,
			estimated: false,
		};
	}

	private buildResponseFormat(input: LLMInput): OpenAI.Chat.Completions.ChatCompletionCreateParams['response_format'] {
		if (input.responseFormat !== 'json') {
			return undefined;
		}

		if (!this.structuredOutputs || input.responseSchema === undefined) {
			return { type: 'json_object' };
		}

		return {
			type: 'json_schema',
			json_schema: {
				name: 'batch_response',
				schema: this.buildStructuredOutputSchema(input.responseSchema),
				strict: true,
			},
		};
	}

	private buildSystemPrompt(input: LLMInput): string {
		if (input.responseFormat === 'json') {
			return 'You must respond with valid JSON that matches the provided schema. Do not include markdown code fences or any explanatory text outside the JSON.';
		}

		return 'You are a helpful assistant.';
	}
}
