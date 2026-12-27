import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { RuleOutput } from '@maat-tools/contracts';
import { LedgerHarness, runCli, scenarioCandidate } from '@maat-tools/testing';

const SAMPLE_CONFIG = resolve(import.meta.dir, '../fixtures/sample-project/maat.config.ts');

const TIMEOUT = 30_000;

const FINDING: RuleOutput = {
	ruleId: 'test@v1',
	ruleIdentifier: { id: 'finding-a' },
	message: 'finding a',
	artifacts: [],
};

async function lastEventForFingerprint(ledgerPath: string, fingerprint: string): Promise<Record<string, unknown>> {
	const content = await readFile(ledgerPath, 'utf-8');
	const events = content
		.trim()
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter((event) => event.fingerprint === fingerprint);
	const last = events.at(-1);
	expect(last).toBeDefined();
	return last as Record<string, unknown>;
}

describe('maat verify', () => {
	const ledger = new LedgerHarness(dirname(SAMPLE_CONFIG));

	beforeEach(async () => await ledger.setup());
	afterEach(async () => await ledger.teardown());

	test(
		'verifies a candidate finding end-to-end',
		async () => {
			const env = { MAAT_TEST_LEDGER: ledger.path };
			const fingerprint = await scenarioCandidate(ledger, FINDING);

			const result = runCli(['verify', '--fingerprint', fingerprint], { config: SAMPLE_CONFIG, env });
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain(`"${fingerprint}" verified`);

			const event = await lastEventForFingerprint(ledger.path, fingerprint);
			expect(event.type).toBe('finding.observed');
		},
		TIMEOUT,
	);
});
