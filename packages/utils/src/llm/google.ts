import { type GenerateContentConfig, type GenerateContentResponseUsageMetadata, GoogleGenAI } from '@google/genai';
import { BaseLLMModel } from './base';
import type { GoogleLLMConfig, LLMInput, LLMModel, LLMOutput, ModelCapabilities, TokenUsage } from './types';
import { validateBaseLLMConfig } from './validation';

const DEFAULT_TIMEOUT_MS = 60_000;

export class GoogleModel extends BaseLLMModel implements LLMModel {
	protected override modelCapabilities: ModelCapabilities;
	private readonly config: GoogleLLMConfig;
	private readonly client: GoogleGenAI;

	public constructor(config: GoogleLLMConfig) {
		super();
		validateBaseLLMConfig(config);
		this.config = config;
		this.modelCapabilities = {
			maxInputTokens: config.maxInputTokens,
			maxOutputTokens: config.maxOutputTokens,
		};
		this.client = new GoogleGenAI({ apiKey: config.apiKey });
	}

	public async call(input: LLMInput): Promise<LLMOutput> {
		const { prompt } = this.sanitize(input);
		const generationConfig: GenerateContentConfig = {
			temperature: 0,
			httpOptions: { timeout: this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS },
			...(input.responseFormat === 'json'
				? {
						responseMimeType: 'application/json' as const,
						responseSchema: input.responseSchema,
					}
				: {}),
		};

		try {
			const result = await this.client.models.generateContent({
				model: this.config.model,
				contents: prompt,
				config: generationConfig,
			});

			const response = result.text ?? '';

			return {
				response,
				usage: this.extractUsage({ metadata: result.usageMetadata, prompt, text: response }),
			};
		} catch (e) {
			throw new Error(`Error calling Google model ${this.config.model}: ${e}`, { cause: e });
		}
	}

	public getCapabilities(): ModelCapabilities {
		return this.modelCapabilities;
	}

	private extractUsage({
		metadata,
		prompt,
		text,
	}: {
		metadata: GenerateContentResponseUsageMetadata | undefined;
		prompt: string;
		text: string;
	}): TokenUsage {
		if (
			!metadata ||
			typeof metadata.promptTokenCount !== 'number' ||
			typeof metadata.candidatesTokenCount !== 'number'
		) {
			return {
				inputTokens: this.calculatePromptSize(prompt),
				outputTokens: this.calculatePromptSize(text),
				estimated: true,
			};
		}

		return {
			inputTokens: metadata.promptTokenCount,
			outputTokens: metadata.candidatesTokenCount,
			estimated: false,
		};
	}
}
