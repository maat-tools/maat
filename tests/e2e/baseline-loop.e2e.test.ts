import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { dirname, resolve } from 'node:path';
import { LedgerHarness, runCli } from '@maat-tools/testing';

const SAMPLE_CONFIG = resolve(import.meta.dir, '../fixtures/sample-project/maat.config.ts');

const TIMEOUT = 30_000;

describe('maat — check → baseline → check loop', () => {
	const ledger = new LedgerHarness(dirname(SAMPLE_CONFIG));

	beforeEach(async () => await ledger.setup());
	afterEach(async () => await ledger.teardown());

	test(
		'findings are filtered out after baselining',
		() => {
			const env = { MAAT_TEST_LEDGER: ledger.path };

			const check1 = runCli(['check', '--ledger'], { config: SAMPLE_CONFIG, env });
			expect(check1.exitCode).toBe(1);

			const base = runCli(['baseline'], { config: SAMPLE_CONFIG, env });
			expect(base.exitCode).toBe(0);
			expect(base.stdout).toContain('Baselined');

			const check2 = runCli(['check', '--ledger'], { config: SAMPLE_CONFIG, env });
			expect(check2.exitCode).toBe(0);
		},
		TIMEOUT,
	);
});
