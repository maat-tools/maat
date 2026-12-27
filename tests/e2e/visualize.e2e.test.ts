import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { dirname, resolve } from 'node:path';
import type { RuleOutput } from '@maat-tools/contracts';
import { LedgerHarness, runCli, scenarioObserved, stripAnsi } from '@maat-tools/testing';

const SAMPLE_CONFIG = resolve(import.meta.dir, '../fixtures/sample-project/maat.config.ts');

const TIMEOUT = 30_000;

const FINDING_A: RuleOutput = {
	ruleId: 'test@v1',
	ruleIdentifier: { id: 'finding-a' },
	message: 'finding a',
	artifacts: [],
};

describe('maat visualize', () => {
	const ledger = new LedgerHarness(dirname(SAMPLE_CONFIG));

	beforeEach(async () => await ledger.setup());
	afterEach(async () => await ledger.teardown());

	test(
		'renders observed findings from the ledger end-to-end',
		async () => {
			await scenarioObserved(ledger, FINDING_A);

			const result = runCli(['visualize'], { config: SAMPLE_CONFIG, env: { MAAT_TEST_LEDGER: ledger.path } });
			expect(result.exitCode).toBe(0);
			const stdout = stripAnsi(result.stdout);
			expect(stdout).toContain('OBSERVED (1)');
			expect(stdout).toContain(FINDING_A.message);
		},
		TIMEOUT,
	);
});
