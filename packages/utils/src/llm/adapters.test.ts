import { describe, expect, spyOn, test } from 'bun:test';
import type Anthropic from '@anthropic-ai/sdk';
import type { GoogleGenAI } from '@google/genai';
import type OpenAI from 'openai';
import { AnthropicModel } from './anthropic';
import { GoogleModel } from './google';
import { buildModelInstance } from './index';
import { OpenAIModel } from './openai';
import type { LLMConfig } from './types';

const ARRAY_SCHEMA = {
	type: 'array',
	items: {
		type: 'object',
		properties: { ok: { type: 'boolean' } },
	},
};

function getAnthropicClient(model: AnthropicModel): Anthropic {
	return (model as unknown as { client: Anthropic }).client;
}

function getOpenAIClient(model: OpenAIModel): OpenAI {
	return (model as unknown as { client: OpenAI }).client;
}

function getGoogleClient(model: GoogleModel): GoogleGenAI {
	return (model as unknown as { client: GoogleGenAI }).client;
}

describe('AnthropicModel', () => {
	test('extracts exact input and output tokens including cache input tokens', async () => {
		const model = new AnthropicModel({
			provider: 'anthropic',
			model: 'claude-sonnet-4-6',
			apiKey: 'test-key',
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		const createSpy = spyOn(getAnthropicClient(model).messages, 'create').mockResolvedValue({
			content: [{ type: 'text', text: 'hello' }],
			usage: {
				input_tokens: 100,
				cache_creation_input_tokens: 20,
				cache_read_input_tokens: 30,
				output_tokens: 45,
			},
		} as unknown as Anthropic.Message);

		const result = await model.call({ prompt: 'ping' });

		expect(createSpy).toHaveBeenCalledTimes(1);
		expect(result).toEqual({
			response: 'hello',
			usage: {
				inputTokens: 150,
				outputTokens: 45,
				estimated: false,
			},
		});
	});

	test('falls back to estimated token usage when usage is omitted', async () => {
		const model = new AnthropicModel({
			provider: 'anthropic',
			model: 'claude-sonnet-4-6',
			apiKey: 'test-key',
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		spyOn(getAnthropicClient(model).messages, 'create').mockResolvedValue({
			content: [{ type: 'text', text: '12345678' }],
		} as unknown as Anthropic.Message);

		const result = await model.call({ prompt: 'ping' });
		const sanitizedPrompt = '<instructions>ping</instructions>';

		expect(result).toEqual({
			response: '12345678',
			usage: {
				inputTokens: model.calculatePromptSize(sanitizedPrompt),
				outputTokens: model.calculatePromptSize('12345678'),
				estimated: true,
			},
		});
	});
	test('disables SDK retries and preserves error cause on rejection', async () => {
		const model = new AnthropicModel({
			provider: 'anthropic',
			model: 'claude-sonnet-4-6',
			apiKey: 'test-key',
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		expect(getAnthropicClient(model).maxRetries).toBe(0);

		const originalError = Object.assign(new Error('rate limited'), { status: 429 });
		spyOn(getAnthropicClient(model).messages, 'create').mockRejectedValue(originalError);

		let caught: unknown;
		try {
			await model.call({ prompt: 'ping' });
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).cause).toBe(originalError);
	});
});

describe('OpenAIModel', () => {
	test('extracts exact prompt and completion tokens for openai provider', async () => {
		const model = new OpenAIModel({
			provider: 'openai',
			model: 'gpt-5-4',
			apiKey: 'test-key',
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		const createSpy = spyOn(getOpenAIClient(model).chat.completions, 'create').mockResolvedValue({
			choices: [{ message: { content: 'world' } }],
			usage: {
				prompt_tokens: 80,
				completion_tokens: 25,
				total_tokens: 105,
			},
		} as unknown as OpenAI.Chat.Completions.ChatCompletion);

		const result = await model.call({ prompt: 'ping' });

		expect(createSpy).toHaveBeenCalledTimes(1);
		expect(result).toEqual({
			response: 'world',
			usage: {
				inputTokens: 80,
				outputTokens: 25,
				estimated: false,
			},
		});
	});

	test('falls back to estimated token usage when usage is omitted for openai-compatible', async () => {
		const model = new OpenAIModel({
			provider: 'openai-compatible',
			model: 'qwen2.5-coder',
			baseUrl: 'http://localhost:11434/v1',
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		spyOn(getOpenAIClient(model).chat.completions, 'create').mockResolvedValue({
			choices: [{ message: { content: '1234' } }],
		} as unknown as OpenAI.Chat.Completions.ChatCompletion);

		const result = await model.call({ prompt: 'hello' });
		const sanitizedPrompt = '<instructions>hello</instructions>';

		expect(result).toEqual({
			response: '1234',
			usage: {
				inputTokens: model.calculatePromptSize(sanitizedPrompt),
				outputTokens: model.calculatePromptSize('1234'),
				estimated: true,
			},
		});
	});

	test('sends json_object and skips unwrapping when structuredOutputs is false', async () => {
		const model = new OpenAIModel({
			provider: 'openai-compatible',
			model: 'deepseek-chat',
			baseUrl: 'https://api.deepseek.com/v1',
			apiKey: 'secret-key',
			structuredOutputs: false,
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		const rawContent = '{"results":[{"ok":true}]}';
		const createSpy = spyOn(getOpenAIClient(model).chat.completions, 'create').mockResolvedValue({
			choices: [{ message: { content: rawContent } }],
			usage: { prompt_tokens: 10, completion_tokens: 5 },
		} as unknown as OpenAI.Chat.Completions.ChatCompletion);

		const result = await model.call({
			prompt: 'return json',
			responseFormat: 'json',
			responseSchema: ARRAY_SCHEMA,
		});

		const requestBody = createSpy.mock.calls[0]?.[0] as { response_format?: unknown };
		expect(requestBody.response_format).toEqual({ type: 'json_object' });
		expect(result.response).toBe(rawContent);
	});

	test('sends json_schema and unwraps results by default for openai-compatible', async () => {
		const model = new OpenAIModel({
			provider: 'openai-compatible',
			model: 'qwen2.5-coder',
			baseUrl: 'http://localhost:11434/v1',
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		const createSpy = spyOn(getOpenAIClient(model).chat.completions, 'create').mockResolvedValue({
			choices: [{ message: { content: '{"results":[{"ok":true}]}' } }],
			usage: { prompt_tokens: 10, completion_tokens: 5 },
		} as unknown as OpenAI.Chat.Completions.ChatCompletion);

		const result = await model.call({
			prompt: 'return json',
			responseFormat: 'json',
			responseSchema: ARRAY_SCHEMA,
		});

		const requestBody = createSpy.mock.calls[0]?.[0] as { response_format?: { type?: string } };
		expect(requestBody.response_format?.type).toBe('json_schema');
		expect(result.response).toBe('[{"ok":true}]');
	});

	test('uses apiKey "not-needed" for localhost, 127.0.0.1, and ::1 without apiKey', () => {
		const hosts = ['http://localhost:11434/v1', 'http://127.0.0.1:11434/v1', 'http://[::1]:11434/v1'];

		for (const baseUrl of hosts) {
			const model = new OpenAIModel({
				provider: 'openai-compatible',
				model: 'llama3',
				baseUrl,
				maxInputTokens: 1000,
				maxOutputTokens: 500,
			});

			expect(getOpenAIClient(model).apiKey).toBe('not-needed');
			expect(getOpenAIClient(model).maxRetries).toBe(0);
		}
	});

	test('disables SDK retries and preserves error cause on rejection', async () => {
		const model = new OpenAIModel({
			provider: 'openai',
			model: 'gpt-5-4',
			apiKey: 'test-key',
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		expect(getOpenAIClient(model).maxRetries).toBe(0);

		const originalError = Object.assign(new Error('upstream error'), { status: 502 });
		spyOn(getOpenAIClient(model).chat.completions, 'create').mockRejectedValue(originalError);

		let caught: unknown;
		try {
			await model.call({ prompt: 'ping' });
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).cause).toBe(originalError);
	});
});

describe('GoogleModel', () => {
	test('extracts exact promptTokenCount and candidatesTokenCount from usageMetadata', async () => {
		const model = new GoogleModel({
			provider: 'google',
			model: 'gemini-3-5-flash',
			apiKey: 'test-key',
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		const generateSpy = spyOn(getGoogleClient(model).models, 'generateContent').mockResolvedValue({
			text: 'gemini-output',
			usageMetadata: {
				promptTokenCount: 120,
				candidatesTokenCount: 35,
				totalTokenCount: 155,
			},
		} as unknown as Awaited<ReturnType<GoogleGenAI['models']['generateContent']>>);

		const result = await model.call({ prompt: 'ping' });

		expect(generateSpy).toHaveBeenCalledTimes(1);
		expect(result).toEqual({
			response: 'gemini-output',
			usage: {
				inputTokens: 120,
				outputTokens: 35,
				estimated: false,
			},
		});
	});

	test('falls back to estimated token usage when usageMetadata is omitted', async () => {
		const model = new GoogleModel({
			provider: 'google',
			model: 'gemini-3-5-flash',
			apiKey: 'test-key',
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		spyOn(getGoogleClient(model).models, 'generateContent').mockResolvedValue({
			text: '123456789012',
		} as unknown as Awaited<ReturnType<GoogleGenAI['models']['generateContent']>>);

		const result = await model.call({ prompt: 'ping' });
		const sanitizedPrompt = '<instructions>ping</instructions>';

		expect(result).toEqual({
			response: '123456789012',
			usage: {
				inputTokens: model.calculatePromptSize(sanitizedPrompt),
				outputTokens: model.calculatePromptSize('123456789012'),
				estimated: true,
			},
		});
	});

	test('preserves error cause on rejection', async () => {
		const model = new GoogleModel({
			provider: 'google',
			model: 'gemini-3-5-flash',
			apiKey: 'test-key',
			maxInputTokens: 1000,
			maxOutputTokens: 500,
		});

		const originalError = Object.assign(new Error('quota exceeded'), { status: 429 });
		spyOn(getGoogleClient(model).models, 'generateContent').mockRejectedValue(originalError);

		let caught: unknown;
		try {
			await model.call({ prompt: 'ping' });
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).cause).toBe(originalError);
	});
});

describe('buildModelInstance validation', () => {
	test('throws for non-integer or non-positive maxInputTokens and maxOutputTokens', () => {
		const invalidConfigs: LLMConfig[] = [
			{ provider: 'anthropic', model: 'claude-sonnet-4-6', maxInputTokens: 0, maxOutputTokens: 100 },
			{ provider: 'anthropic', model: 'claude-sonnet-4-6', maxInputTokens: -5, maxOutputTokens: 100 },
			{ provider: 'anthropic', model: 'claude-sonnet-4-6', maxInputTokens: 100.5, maxOutputTokens: 100 },
			{ provider: 'openai', model: 'gpt-5-4', maxInputTokens: 100, maxOutputTokens: 0 },
			{ provider: 'google', model: 'gemini-3-5-flash', maxInputTokens: 100, maxOutputTokens: -1 },
			{ provider: 'google', model: 'gemini-3-5-flash', maxInputTokens: 100, maxOutputTokens: 10.2 },
		];

		for (const config of invalidConfigs) {
			expect(() => buildModelInstance(config)).toThrow();
		}
	});

	test('throws for empty or whitespace model', () => {
		expect(() =>
			buildModelInstance({ provider: 'anthropic', model: '   ', maxInputTokens: 100, maxOutputTokens: 50 }),
		).toThrow();
		expect(() =>
			buildModelInstance({ provider: 'openai', model: '', maxInputTokens: 100, maxOutputTokens: 50 }),
		).toThrow();
	});

	test('throws for invalid baseUrl or missing apiKey on non-local openai-compatible', () => {
		expect(() =>
			buildModelInstance({
				provider: 'openai-compatible',
				model: 'deepseek-chat',
				baseUrl: '',
				apiKey: 'secret',
				maxInputTokens: 100,
				maxOutputTokens: 50,
			}),
		).toThrow();

		expect(() =>
			buildModelInstance({
				provider: 'openai-compatible',
				model: 'deepseek-chat',
				baseUrl: 'not-a-url',
				apiKey: 'secret',
				maxInputTokens: 100,
				maxOutputTokens: 50,
			}),
		).toThrow();

		expect(() =>
			buildModelInstance({
				provider: 'openai-compatible',
				model: 'deepseek-chat',
				baseUrl: 'https://api.deepseek.com/v1',
				maxInputTokens: 100,
				maxOutputTokens: 50,
			}),
		).toThrow();

		expect(() =>
			buildModelInstance({
				provider: 'openai-compatible',
				model: 'deepseek-chat',
				baseUrl: 'https://api.deepseek.com/v1',
				apiKey: '   ',
				maxInputTokens: 100,
				maxOutputTokens: 50,
			}),
		).toThrow();
	});

	test('throws for unknown provider', () => {
		expect(() =>
			buildModelInstance({
				provider: 'unknown',
				model: 'some-model',
				maxInputTokens: 100,
				maxOutputTokens: 50,
			} as unknown as LLMConfig),
		).toThrow();
	});

	test('throws for invalid maxRetries or maxConcurrency and accepts valid values', () => {
		const invalidConfigs: LLMConfig[] = [
			{ provider: 'anthropic', model: 'claude-sonnet-4-6', maxInputTokens: 100, maxOutputTokens: 50, maxRetries: -1 },
			{ provider: 'anthropic', model: 'claude-sonnet-4-6', maxInputTokens: 100, maxOutputTokens: 50, maxRetries: 1.5 },
			{ provider: 'openai', model: 'gpt-5-4', maxInputTokens: 100, maxOutputTokens: 50, maxConcurrency: 0 },
			{ provider: 'openai', model: 'gpt-5-4', maxInputTokens: 100, maxOutputTokens: 50, maxConcurrency: -2 },
			{ provider: 'google', model: 'gemini-3-5-flash', maxInputTokens: 100, maxOutputTokens: 50, maxConcurrency: 2.5 },
		];

		for (const config of invalidConfigs) {
			expect(() => buildModelInstance(config)).toThrow();
		}

		expect(() =>
			buildModelInstance({
				provider: 'anthropic',
				model: 'claude-sonnet-4-6',
				apiKey: 'test-key',
				maxInputTokens: 100,
				maxOutputTokens: 50,
				maxRetries: 0,
				maxConcurrency: 1,
			}),
		).not.toThrow();
	});
});
