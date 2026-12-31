import { describe, expect, test } from 'bun:test';
import type { Classifier, Collector, Enricher, Rule } from '@maat-tools/contracts';
import { makeCollector, makeRule } from '@maat-tools/testing';
import { Kernel } from './index';

function makeRuleConsumingEnriched(id = 'rule-enriched@v1', codeHash: string | null = 'hash-1'): Rule<'enrichedFacts'> {
	return {
		instanceId: id,
		id,
		needFacts: ['enrichedFacts'] as const,
		evaluate: ({ enrichedFacts }) => ({
			findings: enrichedFacts.map((value, i) => ({
				ruleId: id,
				ruleIdentifier: { value, i },
				message: `finding: ${value}`,
				artifacts: [],
				...(codeHash !== null ? { codeHash } : {}),
			})),
		}),
		describeArtifact: (artifact) => ({ value: String(artifact.data) }),
	};
}

describe('Kernel.run with enrichers', () => {
	test('enricher consumes collector facts and produces new facts for rules', async () => {
		const kernel = new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(makeEnricher())
			.registerRule(makeRuleConsumingEnriched());
		const { findings } = await kernel.run();
		expect(findings).toHaveLength(1);
		expect(findings[0]?.message).toBe('finding: enriched:x');
	});

	test('enricher sets finding.requiresVerification', async () => {
		const kernel = new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(makeEnricher())
			.registerRule(makeRuleConsumingEnriched());
		const { findings } = await kernel.run();
		expect(findings[0]?.requiresVerification).toBe(true);
	});

	test('rule consuming both collector and enriched facts gets requiresVerification', async () => {
		const mixedRule: Rule<'testFacts' | 'enrichedFacts'> = {
			instanceId: 'mixed@v1',
			id: 'mixed@v1',
			needFacts: ['testFacts', 'enrichedFacts'] as const,
			evaluate: ({ testFacts, enrichedFacts }) => ({
				findings: [
					{
						ruleId: 'mixed@v1',
						ruleIdentifier: { count: testFacts.length + enrichedFacts.length },
						message: 'mixed finding',
						artifacts: [],
						codeHash: 'mixed-hash',
					},
				],
			}),
			describeArtifact: (artifact) => ({ value: String(artifact.data) }),
		};

		const { findings } = await new Kernel()
			.registerCollector(makeCollector(['a']))
			.registerEnricher(makeEnricher())
			.registerRule(mixedRule)
			.run();

		expect(findings[0]?.requiresVerification).toBe(true);
	});

	test('pre-check rejects when active enricher required facts are missing', async () => {
		const kernel = new Kernel().registerEnricher(makeEnricher()).registerRule(makeRuleConsumingEnriched());
		await expect(kernel.run()).rejects.toThrow(
			'Missing required facts before execution:\n  - Enricher "test-enricher" requires "testFacts" (no registered collector provides it)',
		);
	});

	test('enricher facts are merged into the global facts pool', async () => {
		const kernel = new Kernel()
			.registerCollector(makeCollector(['a']))
			.registerEnricher(makeEnricher())
			.registerRule(makeRule());
		const { findings } = await kernel.run();
		expect(findings).toHaveLength(1);
		expect(findings[0]?.message).toBe('finding: a');
	});

	test('enricher with empty needFacts produces facts and marks them for verification', async () => {
		const standaloneEnricher: Enricher<never, 'enrichedFacts'> = {
			id: 'standalone-enricher',
			needFacts: [] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async () => ({ facts: { enrichedFacts: ['standalone'] } }),
		};

		const { findings } = await new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(standaloneEnricher)
			.registerRule(makeRuleConsumingEnriched())
			.run();

		expect(findings).toHaveLength(1);
		expect(findings[0]?.message).toBe('finding: standalone');
		expect(findings[0]?.requiresVerification).toBe(true);
	});

	test('enricher array facts merge with collector array facts for the same key', async () => {
		const collector: Collector<'testFacts' | 'enrichedFacts'> = {
			id: 'collector-with-enriched',
			provideFacts: ['testFacts', 'enrichedFacts'] as const,
			collect: async () => ({ testFacts: ['x'], enrichedFacts: ['from-collector'] }),
		};

		const { findings } = await new Kernel()
			.registerCollector(collector)
			.registerEnricher(makeEnricher())
			.registerRule(makeRuleConsumingEnriched())
			.run();

		expect(findings).toHaveLength(2);
		expect(findings.map((f) => f.message).sort()).toEqual(['finding: enriched:x', 'finding: from-collector']);
	});

	test('enricher rejection causes run to reject', async () => {
		const failingEnricher: Enricher<'testFacts', 'enrichedFacts'> = {
			id: 'failing-enricher',
			needFacts: ['testFacts'] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async () => {
				throw new Error('enrich failed');
			},
		};
		const kernel = new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(failingEnricher)
			.registerRule(makeRuleConsumingEnriched());
		await expect(kernel.run()).rejects.toThrow('enrich failed');
	});

	test('enricher receives useCache: true by default', async () => {
		const seenOptions: { useCache?: boolean }[] = [];
		const observingEnricher: Enricher<'testFacts', 'enrichedFacts'> = {
			id: 'observing-enricher',
			needFacts: ['testFacts'] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async (_facts, options) => {
				seenOptions.push(options ?? {});
				return { facts: { enrichedFacts: ['seen'] } };
			},
		};

		await new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(observingEnricher)
			.registerRule(makeRuleConsumingEnriched())
			.run();

		expect(seenOptions).toEqual([{ useCache: true }]);
	});

	test('enricher receives useCache: false when Kernel.run is called with useCache: false', async () => {
		const seenOptions: { useCache?: boolean }[] = [];
		const observingEnricher: Enricher<'testFacts', 'enrichedFacts'> = {
			id: 'observing-enricher',
			needFacts: ['testFacts'] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async (_facts, options) => {
				seenOptions.push(options ?? {});
				return { facts: { enrichedFacts: ['seen'] } };
			},
		};

		await new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(observingEnricher)
			.registerRule(makeRuleConsumingEnriched())
			.run({ useCache: false });

		expect(seenOptions).toEqual([{ useCache: false }]);
	});

	test('standalone enricher receives useCache option from Kernel.run', async () => {
		const seenOptions: { useCache?: boolean }[] = [];
		const standaloneEnricher: Enricher<never, 'enrichedFacts'> = {
			id: 'standalone-enricher',
			needFacts: [] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async (_facts, options) => {
				seenOptions.push(options ?? {});
				return { facts: { enrichedFacts: ['standalone'] } };
			},
		};

		await new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(standaloneEnricher)
			.registerRule(makeRuleConsumingEnriched())
			.run({ useCache: false });

		expect(seenOptions).toEqual([{ useCache: false }]);
	});

	test('enricher with optionalNeedFacts runs without classifier fact, warns, and receives only needFacts', async () => {
		let receivedFacts: Record<string, unknown> | undefined;
		const enricher: Enricher<'testFacts', 'enrichedFacts', 'otherFacts'> = {
			id: 'optional-enricher',
			needFacts: ['testFacts'] as const,
			optionalNeedFacts: ['otherFacts'] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async (facts) => {
				receivedFacts = facts;
				return { facts: { enrichedFacts: facts?.testFacts ?? [] } };
			},
		};

		const { findings, warnings } = await new Kernel()
			.registerCollector(makeCollector(['a']))
			.registerEnricher(enricher)
			.registerRule(makeRuleConsumingEnriched())
			.run();

		expect(receivedFacts).toEqual({ testFacts: ['a'] });
		expect(findings).toHaveLength(1);
		expect(findings[0]?.message).toBe('finding: a');
		expect(warnings).toEqual([
			'Enricher "optional-enricher" declares optional facts (otherFacts) that no registered classifier provides; running without classifier pre-filtering.',
		]);
	});

	test('enricher with optionalNeedFacts ignores collector facts with the same key and warns when no classifier provides it', async () => {
		let receivedFacts: Record<string, unknown> | undefined;
		const collector: Collector<'testFacts' | 'otherFacts'> = {
			id: 'collector-with-other',
			provideFacts: ['testFacts', 'otherFacts'] as const,
			collect: async () => ({ testFacts: ['a'], otherFacts: ['from-collector'] }),
		};
		const enricher: Enricher<'testFacts', 'enrichedFacts', 'otherFacts'> = {
			id: 'optional-enricher',
			needFacts: ['testFacts'] as const,
			optionalNeedFacts: ['otherFacts'] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async (facts) => {
				receivedFacts = facts;
				return { facts: { enrichedFacts: facts?.otherFacts ?? facts?.testFacts ?? [] } };
			},
		};

		const { findings, warnings } = await new Kernel()
			.registerCollector(collector)
			.registerEnricher(enricher)
			.registerRule(makeRuleConsumingEnriched())
			.run();

		expect(receivedFacts).toEqual({ testFacts: ['a'] });
		expect(findings).toHaveLength(1);
		expect(findings[0]?.message).toBe('finding: a');
		expect(warnings).toEqual([
			'Enricher "optional-enricher" declares optional facts (otherFacts) that no registered classifier provides; running without classifier pre-filtering.',
		]);
	});

	test('enricher with optionalNeedFacts receives both needFacts and classifier fact when produced without warnings', async () => {
		let receivedFacts: Record<string, unknown> | undefined;
		const classifier: Classifier<'testFacts', 'otherFacts'> = {
			id: 'test-classifier',
			needFacts: ['testFacts'] as const,
			provideFacts: ['otherFacts'] as const,
			classify: async (facts) => ({
				facts: { otherFacts: (facts?.testFacts ?? []).map((value) => `classified:${value}`) },
			}),
		};
		const enricher: Enricher<'testFacts', 'enrichedFacts', 'otherFacts'> = {
			id: 'optional-enricher',
			needFacts: ['testFacts'] as const,
			optionalNeedFacts: ['otherFacts'] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async (facts) => {
				receivedFacts = facts;
				return { facts: { enrichedFacts: facts?.otherFacts ?? facts?.testFacts ?? [] } };
			},
		};

		const { findings, warnings } = await new Kernel()
			.registerCollector(makeCollector(['a']))
			.registerClassifier(classifier)
			.registerEnricher(enricher)
			.registerRule(makeRuleConsumingEnriched())
			.run();

		expect(receivedFacts).toEqual({ testFacts: ['a'], otherFacts: ['classified:a'] });
		expect(findings).toHaveLength(1);
		expect(findings[0]?.message).toBe('finding: classified:a');
		expect(findings[0]?.requiresVerification).toBe(true);
		expect(warnings).toEqual([]);
	});

	test('throws when a probabilistic finding omits or blanks codeHash', async () => {
		const missingKernel = new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(makeEnricher())
			.registerRule(makeRuleConsumingEnriched('rule-missing@v1', null));
		await expect(missingKernel.run()).rejects.toThrow(/rule-missing@v1.*[a-f0-9]{64}/);

		const blankKernel = new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(makeEnricher())
			.registerRule(makeRuleConsumingEnriched('rule-blank@v1', '   '));
		await expect(blankKernel.run()).rejects.toThrow(/rule-blank@v1.*[a-f0-9]{64}/);
	});
});

function makeEnricher(): Enricher<'testFacts', 'enrichedFacts'> {
	return {
		id: 'test-enricher',
		needFacts: ['testFacts'] as const,
		provideFacts: ['enrichedFacts'] as const,
		enrich: async ({ testFacts }: { testFacts: string[] } = { testFacts: [] }) => ({
			facts: { enrichedFacts: testFacts.map((v) => `enriched:${v}`) },
		}),
	};
}
