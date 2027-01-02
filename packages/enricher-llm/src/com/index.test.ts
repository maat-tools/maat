import { describe, expect, spyOn, test } from 'bun:test';
import { LOGGER_BRAND, type Logger, type TokenUsage } from '@maat-tools/contracts';
import type { FunctionSignature } from '@maat-tools/vocabulary';
import createCoMEnricher, { CoMEnricherLLM } from './index';

function createLogger(): Logger & { warnings: string[] } {
	const warnings: string[] = [];
	return {
		[LOGGER_BRAND]: true,
		warnings,
		warn(message: string) {
			warnings.push(message);
		},
	};
}

function makeSignature(overrides: { name: string; heterogeneous: boolean; returnValues: string[] }): FunctionSignature {
	return {
		file: 'src/service.ts',
		name: overrides.name,
		input: {
			parameters: [{ name: 'id', type: 'string', position: 0 }],
			heterogeneous: false,
		},
		output: {
			returnType: overrides.heterogeneous ? 'string | null' : 'string',
			heterogeneous: overrides.heterogeneous,
			returnSites: overrides.returnValues.map((value, index) => ({
				value,
				location: { file: 'src/service.ts', line: index + 1, column: 1 },
			})),
		},
		location: { file: 'src/service.ts', line: 1, column: 1 },
		exported: true,
		codeHash: 'test-code-hash',
	};
}

function createEnricher(logger: Logger = createLogger()) {
	return new CoMEnricherLLM(
		{
			provider: 'google',
			model: 'gemini-3-5-flash',
			apiKey: 'test-key',
			maxInputTokens: 10_000,
			maxOutputTokens: 10_000,
		},
		logger,
	);
}

type EvaluateInBatchesFn = (args: {
	items: FunctionSignature[];
	useCache?: boolean;
	onTokenUsage?: (usage: TokenUsage) => void;
}) => Promise<{
	items: { item: FunctionSignature; result: { isCoM: boolean; reason: string } }[];
}>;

describe('CoMEnricherLLM', () => {
	test('factory forwards context.logger to CoMEnricherLLM', () => {
		const logger = createLogger();
		const enricher = createCoMEnricher(
			{
				provider: 'google',
				model: 'gemini-3-5-flash',
				apiKey: 'test-key',
				maxInputTokens: 10_000,
				maxOutputTokens: 10_000,
				maxConcurrency: 8,
			},
			{ rootDir: '/tmp', logger },
		);

		expect(enricher).toBeInstanceOf(CoMEnricherLLM);
		expect(logger.warnings.length).toBeGreaterThanOrEqual(1);
	});

	test('returns empty candidates without calling evaluateInBatches when all signatures are homogeneous', async () => {
		const enricher = createEnricher();
		const spy = spyOn(enricher as unknown as { evaluateInBatches: EvaluateInBatchesFn }, 'evaluateInBatches');

		const result = await enricher.enrich({
			functionSignatures: [
				makeSignature({ name: 'alpha', heterogeneous: false, returnValues: ['null', 'null'] }),
				makeSignature({ name: 'beta', heterogeneous: false, returnValues: ['"ok"'] }),
			],
		});

		expect(spy).not.toHaveBeenCalled();
		expect(result).toEqual({ facts: { comCandidates: [] } });
	});

	test('forwards only heterogeneous signatures with duplicate return values and maps only isCoM results', async () => {
		const enricher = createEnricher();
		const duplicateA = makeSignature({ name: 'findFirst', heterogeneous: true, returnValues: ['null', 'null'] });
		const duplicateB = makeSignature({ name: 'findSecond', heterogeneous: true, returnValues: ['null', 'null'] });
		const uniqueHet = makeSignature({ name: 'parse', heterogeneous: true, returnValues: ['"ok"', '"err"'] });
		const homogeneousDup = makeSignature({ name: 'same', heterogeneous: false, returnValues: ['null', 'null'] });

		let forwardedItems: FunctionSignature[] = [];
		let forwardedUseCache: boolean | undefined;
		let forwardedOnTokenUsage: ((usage: TokenUsage) => void) | undefined;
		const onTokenUsage = () => {};
		const spy = spyOn(
			enricher as unknown as { evaluateInBatches: EvaluateInBatchesFn },
			'evaluateInBatches',
		).mockImplementation(async ({ items, useCache, onTokenUsage: callback }) => {
			forwardedItems = items;
			forwardedUseCache = useCache;
			forwardedOnTokenUsage = callback;
			return {
				items: [
					{ item: duplicateA, result: { isCoM: true, reason: 'null encodes both missing and error' } },
					{ item: duplicateB, result: { isCoM: false, reason: 'single meaning' } },
				],
			};
		});

		const result = await enricher.enrich(
			{
				functionSignatures: [duplicateA, uniqueHet, homogeneousDup, duplicateB],
			},
			{ useCache: false, onTokenUsage },
		);

		expect(spy).toHaveBeenCalledTimes(1);
		expect(forwardedUseCache).toBe(false);
		expect(forwardedOnTokenUsage).toBe(onTokenUsage);
		expect(forwardedItems.map((sig) => sig.name)).toEqual(['findFirst', 'findSecond']);
		expect(result).toEqual({
			facts: {
				comCandidates: [
					{
						signature: duplicateA,
						reason: 'null encodes both missing and error',
					},
				],
			},
		});
	});
});
