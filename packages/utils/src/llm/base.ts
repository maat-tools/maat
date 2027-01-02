import type { JsonArraySchema, JsonSchema, LLMInput, ModelCapabilities } from './types';

export const KEY_INSTRUCTIONS_SUFFIX =
	'\n\nEach result object must include "_key": K where K is the key from the corresponding "--- Item N (key: K) ---" header.';

const OPTIMAL_INPUT_CONTEXT_RATIO = 0.3;
const MAX_INPUT_CONTEXT_RATIO = 0.9;

export abstract class BaseLLMModel {
	protected abstract modelCapabilities: ModelCapabilities;

	private SCHEMA_TOKEN_ESTIMATES = {
		boolean: 5,
		number: 5,
		string: 50,
		unknown: 20,
		objectBraces: 2,
		objectKeyOverhead: 6,
		arrayBrackets: 2,
		arrayItemMultiplier: 2,
		emptyArray: 10,
	} as const;

	protected sanitize(input: LLMInput): LLMInput {
		let prompt = `<instructions>${input.prompt}</instructions>`;

		if (input.context) {
			prompt += `\n<context>${input.context}</context>`;
		}

		return { ...input, prompt };
	}

	public isWithinTokenLimit(prompt: string): boolean {
		const promptTokens = this.calculatePromptSize(prompt);

		return promptTokens <= this.modelCapabilities.maxInputTokens;
	}

	public calculatePromptSize(prompt: string): number {
		// Simple token estimation: 1 token ~ 4 characters in English
		return Math.ceil(prompt.length / 4);
	}

	public computeBatchBudget(
		instructions: string,
		responseSchema: JsonArraySchema,
	): { availableInputTokens: number; maxItemsByOutput: number; exceededOptimalContext: boolean } {
		const caps = this.modelCapabilities;
		const fixedPrompt = `<instructions>${instructions}${KEY_INSTRUCTIONS_SUFFIX}</instructions>\n<context></context>`;
		const fixedTokens = this.calculatePromptSize(fixedPrompt);

		let availableInputTokens = Math.floor(caps.maxInputTokens * OPTIMAL_INPUT_CONTEXT_RATIO) - fixedTokens;
		let exceededOptimalContext = false;

		if (availableInputTokens <= 0) {
			availableInputTokens = Math.floor(caps.maxInputTokens * MAX_INPUT_CONTEXT_RATIO) - fixedTokens;
			exceededOptimalContext = true;
		}

		if (availableInputTokens <= 0) {
			throw new Error('Fixed prompt exceeds available input token budget');
		}

		const outputSafetyMargin = Math.ceil(caps.maxOutputTokens * 0.15);
		const availableOutputTokens = caps.maxOutputTokens - outputSafetyMargin;
		const wrappedItemSchema: JsonSchema = {
			...responseSchema.items,
			properties: {
				_key: { type: 'string' },
				...(responseSchema.items.properties ?? {}),
			},
		};
		const estimatedOutputTokensPerItem = this.estimateSchemaTokens(wrappedItemSchema);
		const maxItemsByOutput = Math.max(1, Math.floor(availableOutputTokens / estimatedOutputTokensPerItem));

		return { availableInputTokens, maxItemsByOutput, exceededOptimalContext };
	}

	protected buildStructuredOutputSchema(responseSchema: Record<string, unknown>): Record<string, unknown> {
		return {
			type: 'object',
			properties: { results: this.toStrictJsonSchema(responseSchema) },
			required: ['results'],
			additionalProperties: false,
		};
	}

	protected unwrapStructuredOutput(text: string): string {
		try {
			const parsed = JSON.parse(text) as { results?: unknown };
			if (parsed && typeof parsed === 'object' && Array.isArray(parsed.results)) {
				return JSON.stringify(parsed.results);
			}
		} catch {
			// Not valid JSON — leave as-is and let the caller's parser report it.
		}

		return text;
	}

	private toStrictJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
		if (schema.type === 'object' && schema.properties && typeof schema.properties === 'object') {
			const properties = schema.properties as Record<string, Record<string, unknown>>;
			const strictProperties: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(properties)) {
				strictProperties[key] = this.toStrictJsonSchema(value);
			}

			return {
				...schema,
				properties: strictProperties,
				required: Object.keys(properties),
				additionalProperties: false,
			};
		}

		if (schema.type === 'array' && schema.items && typeof schema.items === 'object') {
			return {
				...schema,
				items: this.toStrictJsonSchema(schema.items as Record<string, unknown>),
			};
		}

		return { ...schema };
	}

	private estimateSchemaTokens(schema: JsonSchema): number {
		switch (schema.type) {
			case 'boolean':
				return this.SCHEMA_TOKEN_ESTIMATES.boolean;
			case 'number':
				return this.SCHEMA_TOKEN_ESTIMATES.number;
			case 'string':
				return this.SCHEMA_TOKEN_ESTIMATES.string;
			case 'object': {
				const entries = Object.entries(schema.properties ?? {});
				const overhead =
					this.SCHEMA_TOKEN_ESTIMATES.objectKeyOverhead * entries.length + this.SCHEMA_TOKEN_ESTIMATES.objectBraces;

				return overhead + entries.reduce((sum, [, v]) => sum + this.estimateSchemaTokens(v), 0);
			}
			case 'array':
				return schema.items
					? this.estimateSchemaTokens(schema.items) * this.SCHEMA_TOKEN_ESTIMATES.arrayItemMultiplier +
							this.SCHEMA_TOKEN_ESTIMATES.arrayBrackets
					: this.SCHEMA_TOKEN_ESTIMATES.emptyArray;
			default:
				return this.SCHEMA_TOKEN_ESTIMATES.unknown;
		}
	}
}
