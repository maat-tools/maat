import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { FindingStatus } from '@maat-tools/contracts';
import { LedgerHarness, runCli, stripAnsi } from '@maat-tools/testing';

const SAMPLE_CONFIG = resolve(import.meta.dir, '../fixtures/sample-project/maat.config.ts');
const CLEAN_CONFIG = resolve(import.meta.dir, '../fixtures/clean-project/maat.config.ts');

const TIMEOUT = 30_000;

async function readLedgerEvents(ledgerPath: string): Promise<Record<string, unknown>[]> {
	const content = await readFile(ledgerPath, 'utf-8');
	if (!content.trim()) {
		return [];
	}

	return content
		.trim()
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('maat check', () => {
	const ledger = new LedgerHarness(dirname(SAMPLE_CONFIG));

	beforeEach(async () => await ledger.setup());
	afterEach(async () => await ledger.teardown());

	test(
		'reports findings and exits 1 in strict mode',
		() => {
			const result = runCli(['check'], { config: SAMPLE_CONFIG });
			expect(result.exitCode).toBe(1);
			expect(result.stdout).toContain('cop-args');
			expect(result.stdout).toContain('com');
		},
		TIMEOUT,
	);

	test(
		'clean codebase exits 0 with success message',
		() => {
			const result = runCli(['check'], { config: CLEAN_CONFIG });
			expect(result.exitCode).toBe(0);
			expect(stripAnsi(result.stdout)).toContain('No findings detected');
		},
		TIMEOUT,
	);

	test(
		'check --ledger seeds observed events end-to-end',
		async () => {
			const result = runCli(['check', '--ledger'], {
				config: SAMPLE_CONFIG,
				env: { MAAT_TEST_LEDGER: ledger.path },
			});
			expect(result.exitCode).toBe(1);

			const events = await readLedgerEvents(ledger.path);
			expect(events.some((e) => e.type === FindingStatus.OBSERVED)).toBe(true);
		},
		TIMEOUT,
	);
});
