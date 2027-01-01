import { describe, expect, spyOn, test } from 'bun:test';
import { GeminiAIModel } from '@maat-tools/utils';
import type { FunctionSignature } from '@maat-tools/vocabulary';
import { CoMEnricherLLM } from './index';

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

function createEnricher() {
	return new CoMEnricherLLM({
		provider: 'google',
		model: GeminiAIModel.Gemini_3_5_Flash,
		extra: { apiKey: 'test-key' },
	});
}

type BatchedInteractFn = (args: { items: FunctionSignature[] }) => Promise<{
	items: { item: FunctionSignature; result: { isCoM: boolean; reason: string } }[];
	usedTokens: number;
	cost: number;
}>;

describe('CoMEnricherLLM', () => {
	test('returns empty candidates without calling batchedInteract when all signatures are homogeneous', async () => {
		const enricher = createEnricher();
		const spy = spyOn(enricher as unknown as { batchedInteract: BatchedInteractFn }, 'batchedInteract');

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
		const spy = spyOn(
			enricher as unknown as { batchedInteract: BatchedInteractFn },
			'batchedInteract',
		).mockImplementation(async ({ items }) => {
			forwardedItems = items;
			return {
				items: [
					{ item: duplicateA, result: { isCoM: true, reason: 'null encodes both missing and error' } },
					{ item: duplicateB, result: { isCoM: false, reason: 'single meaning' } },
				],
				usedTokens: 42,
				cost: 0,
			};
		});

		const result = await enricher.enrich({
			functionSignatures: [duplicateA, uniqueHet, homogeneousDup, duplicateB],
		});

		expect(spy).toHaveBeenCalledTimes(1);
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
			usedTokens: 42,
		});
	});
});
