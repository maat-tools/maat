import Anthropic from '@anthropic-ai/sdk';
import { BaseLLMModel } from './base';
import type { AnthropicLLMConfig, LLMInput, LLMModel, LLMOutput, ModelCapabilities, TokenUsage } from './types';
import { validateBaseLLMConfig } from './validation';

const DEFAULT_TIMEOUT_MS = 60_000;

function extractText(content: Anthropic.ContentBlock[]): string {
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === 'text') {
			parts.push(block.text);
		}
	}
	return parts.join('');
}

export class AnthropicModel extends BaseLLMModel implements LLMModel {
	protected override modelCapabilities: ModelCapabilities;
	private readonly config: AnthropicLLMConfig;
	private readonly client: Anthropic;

	public constructor(config: AnthropicLLMConfig) {
		super();
		validateBaseLLMConfig(config);
		this.config = config;
		this.modelCapabilities = {
			maxInputTokens: config.maxInputTokens,
			maxOutputTokens: config.maxOutputTokens,
		};
		this.client = new Anthropic({ apiKey: config.apiKey, maxRetries: 0 });
	}

	public async call(input: LLMInput): Promise<LLMOutput> {
		const { prompt } = this.sanitize(input);
		const useSchema = input.responseFormat === 'json' && input.responseSchema !== undefined;

		try {
			const result = await this.client.messages.create(
				{
					model: this.config.model,
					max_tokens: this.modelCapabilities.maxOutputTokens,
					system: this.buildSystemPrompt(input),
					...(useSchema
						? {
								output_config: {
									format: {
										type: 'json_schema' as const,
										schema: this.buildStructuredOutputSchema(input.responseSchema),
									},
								},
							}
						: {}),
					messages: [{ role: 'user', content: prompt }],
				},
				{ timeout: this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS },
			);

			const rawText = extractText(result.content);
			const response = useSchema ? this.unwrapStructuredOutput(rawText) : rawText;

			return {
				response,
				usage: this.extractUsage({ usage: result.usage, prompt, text: response }),
			};
		} catch (e) {
			throw new Error(`Error calling Anthropic model ${this.config.model}: ${e}`, { cause: e });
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
		usage: Anthropic.Usage | undefined;
		prompt: string;
		text: string;
	}): TokenUsage {
		if (!usage || typeof usage.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') {
			return {
				inputTokens: this.calculatePromptSize(prompt),
				outputTokens: this.calculatePromptSize(text),
				estimated: true,
			};
		}

		const cacheCreation = usage.cache_creation_input_tokens ?? 0;
		const cacheRead = usage.cache_read_input_tokens ?? 0;

		return {
			inputTokens: usage.input_tokens + cacheCreation + cacheRead,
			outputTokens: usage.output_tokens,
			estimated: false,
		};
	}

	private buildSystemPrompt(input: LLMInput): string {
		if (input.responseFormat === 'json') {
			return 'You must respond with valid JSON that matches the provided schema. Do not include markdown code fences or any explanatory text outside the JSON.';
		}

		return 'You are a helpful assistant.';
	}
}
