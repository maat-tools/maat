import { describe, expect, spyOn, test } from 'bun:test';
import type { EnricherOptions } from '@maat-tools/contracts';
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
		model: 'gemini-3-5-flash',
		apiKey: 'test-key',
		maxInputTokens: 10_000,
		maxOutputTokens: 10_000,
	});
}

type BatchedInteractFn = (args: { items: FunctionSignature[]; options?: EnricherOptions }) => Promise<{
	items: { item: FunctionSignature; result: { isCoM: boolean; reason: string } }[];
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
		let forwardedOptions: EnricherOptions | undefined;
		const onTokenUsage = () => {};
		const spy = spyOn(
			enricher as unknown as { batchedInteract: BatchedInteractFn },
			'batchedInteract',
		).mockImplementation(async ({ items, options }) => {
			forwardedItems = items;
			forwardedOptions = options;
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
			{ onTokenUsage },
		);

		expect(spy).toHaveBeenCalledTimes(1);
		expect(forwardedOptions?.onTokenUsage).toBe(onTokenUsage);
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
