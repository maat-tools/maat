import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { dirname, resolve } from 'node:path';
import { LedgerHarness, runCli } from '@maat-tools/testing';

const SAMPLE_CONFIG = resolve(import.meta.dir, '../fixtures/sample-project/maat.config.ts');

const TIMEOUT = 30_000;

function extractFingerprint(stdout: string): string {
	const match = stdout.match(/\b[a-f0-9]{64}\b/);
	expect(match).not.toBeNull();
	return match?.[0] as string;
}

describe('maat resolve', () => {
	const ledger = new LedgerHarness(dirname(SAMPLE_CONFIG));

	beforeEach(async () => await ledger.setup());
	afterEach(async () => await ledger.teardown());

	test(
		'resolves an observed finding end-to-end',
		() => {
			const env = { MAAT_TEST_LEDGER: ledger.path };

			const check = runCli(['check', '--ledger'], { config: SAMPLE_CONFIG, env });
			const fingerprint = extractFingerprint(check.stdout);

			const result = runCli(['resolve', '--fingerprint', fingerprint], { config: SAMPLE_CONFIG, env });
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain(`"${fingerprint}" resolved`);
		},
		TIMEOUT,
	);
});
