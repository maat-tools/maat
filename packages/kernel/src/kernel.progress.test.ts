import { describe, expect, test } from 'bun:test';
import type { Classifier, Enricher, Rule, TokenUsage } from '@maat-tools/contracts';
import { makeCollector, makeEnricher, makeRule } from '@maat-tools/testing';
import { Kernel } from './index';

function makeRuleConsumingEnriched(id = 'rule-enriched@v1'): Rule<'enrichedFacts'> {
	return {
		instanceId: id,
		id,
		needFacts: ['enrichedFacts'] as const,
		evaluate: () => ({ findings: [] }),
		describeArtifact: (artifact) => ({ value: String(artifact.data) }),
	};
}

describe('Kernel.run progress events', () => {
	test('emits collector:start and collector:done for every collector', async () => {
		const events: unknown[] = [];
		const kernel = new Kernel()
			.registerCollector(makeCollector(['a'], 'collector-a'))
			.registerCollector(makeCollector(['b'], 'collector-b'))
			.registerRule(makeRule());

		await kernel.run({
			onProgress: (event) => events.push(event),
		});

		const starts = events.filter((e) => (e as { type: string }).type === 'collector:start');
		const dones = events.filter((e) => (e as { type: string }).type === 'collector:done');

		expect(starts).toHaveLength(2);
		expect(dones).toHaveLength(2);
		expect(starts.map((e) => (e as { collectorId: string }).collectorId).sort()).toEqual([
			'collector-a',
			'collector-b',
		]);
		expect(dones.map((e) => (e as { collectorId: string }).collectorId).sort()).toEqual(['collector-a', 'collector-b']);
		for (const event of events) {
			expect((event as { index: number }).index).toBeGreaterThanOrEqual(0);
			expect((event as { total: number }).total).toBe(2);
		}
	});

	test('emits enricher:start and enricher:done for every active enricher', async () => {
		const events: unknown[] = [];
		const kernel = new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(makeEnricher())
			.registerRule(makeRuleConsumingEnriched());

		await kernel.run({
			onProgress: (event) => events.push(event),
		});

		const starts = events.filter((e) => (e as { type: string }).type === 'enricher:start');
		const dones = events.filter((e) => (e as { type: string }).type === 'enricher:done');

		expect(starts).toHaveLength(1);
		expect(dones).toHaveLength(1);
		expect((starts[0] as { enricherId: string }).enricherId).toBe('test-enricher');
		expect((dones[0] as { enricherId: string }).enricherId).toBe('test-enricher');
		expect(dones[0]).toEqual({
			type: 'enricher:done',
			enricherId: 'test-enricher',
			index: 0,
			total: 1,
		});
	});

	test('forwards onTokenUsage to active classifiers and enrichers', async () => {
		const reported: TokenUsage[] = [];
		const classifier: Classifier<'testFacts', 'otherFacts'> = {
			id: 'token-classifier',
			needFacts: ['testFacts'] as const,
			provideFacts: ['otherFacts'] as const,
			classify: async (_facts, options) => {
				options?.onTokenUsage?.({ inputTokens: 300, outputTokens: 50, estimated: false });
				return { facts: { otherFacts: [] } };
			},
		};
		const enricher: Enricher<'testFacts', 'enrichedFacts', 'otherFacts'> = {
			id: 'token-enricher',
			needFacts: ['testFacts'] as const,
			optionalNeedFacts: ['otherFacts'] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async (_facts, options) => {
				options?.onTokenUsage?.({ inputTokens: 900, outputTokens: 200, estimated: true });
				return { facts: { enrichedFacts: [] } };
			},
		};

		await new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerClassifier(classifier)
			.registerEnricher(enricher)
			.registerRule(makeRuleConsumingEnriched())
			.run({
				onTokenUsage: (usage) => reported.push(usage),
			});

		expect(reported).toEqual([
			{ inputTokens: 300, outputTokens: 50, estimated: false },
			{ inputTokens: 900, outputTokens: 200, estimated: true },
		]);
	});

	test('unconsumed enricher emits no progress events', async () => {
		const events: unknown[] = [];
		const skippedEnricher: Enricher<'otherFacts', 'enrichedFacts'> = {
			id: 'skipped-enricher',
			needFacts: ['otherFacts'] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async () => ({ facts: { enrichedFacts: [] } }),
		};
		const kernel = new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(skippedEnricher)
			.registerRule(makeRule());

		await kernel.run({
			onProgress: (event) => events.push(event),
		});

		expect(events.some((e) => (e as { type: string }).type === 'enricher:start')).toBe(false);
		expect(events.some((e) => (e as { type: string }).type === 'enricher:done')).toBe(false);
	});

	test('empty-needFacts active enricher emits done without enriched payload', async () => {
		const events: unknown[] = [];
		const enricher: Enricher<never, 'enrichedFacts'> = {
			id: 'standalone-enricher',
			needFacts: [] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async () => ({ facts: { enrichedFacts: [] } }),
		};

		await new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(enricher)
			.registerRule(makeRuleConsumingEnriched())
			.run({
				onProgress: (event) => events.push(event),
			});

		const done = events.find((e) => (e as { type: string }).type === 'enricher:done');
		expect(done).toEqual({
			type: 'enricher:done',
			enricherId: 'standalone-enricher',
			index: 0,
			total: 1,
		});
	});
});
