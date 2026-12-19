import { describe, expect, test } from 'bun:test';
import {
	type FindingState,
	FindingStatus,
	type Insight,
	type InsightInput,
	type LedgerEvent,
	type LedgerStorage,
} from '@maat-tools/contracts';
import { Ledger, type MaatConfig } from '@maat-tools/core';
import type { Kernel } from '@maat-tools/kernel';
import type { StdoutPresenter } from '@maat-tools/utils';
import { Command } from 'commander';
import { MaatCommandBase } from './base';

class TestCommand extends MaatCommandBase {
	public run(input: InsightInput) {
		return this.runInsightsIfEnabled(input);
	}
}

function makeState(overrides: Partial<FindingState> & Pick<FindingState, 'fingerprint' | 'ruleId'>): FindingState {
	return {
		entryId: 'entry-1',
		runId: 'run-1',
		timestamp: '2026-01-01T00:00:00.000Z',
		type: FindingStatus.OBSERVED,
		instanceId: overrides.ruleId,
		message: 'finding message',
		artifacts: [],
		requiresVerification: false,
		...overrides,
	};
}

describe('MaatCommandBase.runInsightsIfEnabled()', () => {
	test('filters events by the fingerprint set of findings matching needRules, including lean transitions', async () => {
		let received: InsightInput | undefined;
		const insight: Insight = {
			id: 'test/capture@v1',
			needRules: ['maat-tools/coupling-rules/pure-imports@v1'],
			analyze(input) {
				received = input;
				return [];
			},
		};

		const findings: FindingState[] = [
			makeState({
				fingerprint: 'fp-match',
				ruleId: 'maat-tools/coupling-rules/pure-imports@v1',
				type: FindingStatus.RESOLVED,
			}),
			makeState({
				fingerprint: 'fp-other',
				ruleId: 'maat-tools/git-rules/churn@v1',
				type: FindingStatus.OBSERVED,
			}),
		];

		const events: LedgerEvent[] = [
			{
				entryId: 'e1',
				runId: 'r1',
				timestamp: '2026-01-01T00:00:00.000Z',
				fingerprint: 'fp-match',
				type: FindingStatus.OBSERVED,
				ruleId: 'maat-tools/coupling-rules/pure-imports@v1',
				instanceId: 'maat-tools/coupling-rules/pure-imports@v1',
				message: 'finding message',
				artifacts: [],
				requiresVerification: false,
			},
			{
				entryId: 'e2',
				runId: 'r2',
				timestamp: '2026-01-02T00:00:00.000Z',
				fingerprint: 'fp-match',
				type: FindingStatus.RESOLVED,
			},
			{
				entryId: 'e3',
				runId: 'r1',
				timestamp: '2026-01-01T00:00:00.000Z',
				fingerprint: 'fp-other',
				type: FindingStatus.OBSERVED,
				ruleId: 'maat-tools/git-rules/churn@v1',
				instanceId: 'maat-tools/git-rules/churn@v1',
				message: 'other finding',
				artifacts: [],
				requiresVerification: false,
			},
		];

		const storage: LedgerStorage = {
			readAll: async () => events,
			append: async () => {},
			appendMany: async () => {},
		};
		const command = new TestCommand(
			new Command(),
			{ collectors: [], rules: [] } as MaatConfig,
			{} as Kernel,
			[insight],
			{} as StdoutPresenter,
			new Ledger(storage),
		);

		await command.run({ findings, events });

		expect(received?.findings.map((f) => f.fingerprint)).toEqual(['fp-match']);
		expect(received?.events.map((e) => e.entryId)).toEqual(['e1', 'e2']);
	});
});
