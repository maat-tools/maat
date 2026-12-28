import { describe, expect, test } from 'bun:test';
import type { Enricher, Rule } from '@maat-tools/contracts';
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
		expect((dones[0] as { enriched: { usedTokens?: number } }).enriched).toEqual({
			usedTokens: undefined,
		});
	});

	test('enricher:done reports usedTokens', async () => {
		const events: unknown[] = [];
		const enricher: Enricher<'testFacts', 'enrichedFacts'> = {
			id: 'token-enricher',
			needFacts: ['testFacts'] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async () => ({ facts: { enrichedFacts: [] }, usedTokens: 42 }),
		};

		await new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(enricher)
			.registerRule(makeRuleConsumingEnriched())
			.run({
				onProgress: (event) => events.push(event),
			});

		const done = events.find((e) => (e as { type: string }).type === 'enricher:done');
		expect(done).toBeDefined();
		expect((done as { enriched: { usedTokens?: number } }).enriched).toEqual({
			usedTokens: 42,
		});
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

	test('empty-needFacts active enricher emits done with returned tokens', async () => {
		const events: unknown[] = [];
		const enricher: Enricher<never, 'enrichedFacts'> = {
			id: 'standalone-enricher',
			needFacts: [] as const,
			provideFacts: ['enrichedFacts'] as const,
			enrich: async () => ({ facts: { enrichedFacts: [] }, usedTokens: 7 }),
		};

		await new Kernel()
			.registerCollector(makeCollector(['x']))
			.registerEnricher(enricher)
			.registerRule(makeRuleConsumingEnriched())
			.run({
				onProgress: (event) => events.push(event),
			});

		const done = events.find((e) => (e as { type: string }).type === 'enricher:done');
		expect(done).toBeDefined();
		expect((done as { enriched: { usedTokens?: number } }).enriched).toEqual({
			usedTokens: 7,
		});
	});
});
