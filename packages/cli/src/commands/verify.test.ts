import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FindingStatus, type RuleOutput } from '@maat-tools/contracts';
import type { Ledger, MaatConfig } from '@maat-tools/core';
import {
	ConsoleCapture,
	ExitCapture,
	LedgerHarness,
	makeKernel,
	scenarioBaselined,
	scenarioCandidate,
	scenarioObserved,
	scenarioResolved,
} from '@maat-tools/testing';
import { StdoutPresenter } from '@maat-tools/utils';
import { Command } from 'commander';
import { Verify } from './verify';

const FINDING: RuleOutput = {
	ruleId: 'test@v1',
	ruleIdentifier: { id: 'finding-a' },
	message: 'finding a',
	artifacts: [],
};

const BASE_CONFIG: MaatConfig = {
	collectors: [],
	rules: [],
};

async function seedRevokedFromCandidate(ledgerHarness: LedgerHarness, reason = 'revoked in test'): Promise<string> {
	const fingerprint = await scenarioCandidate(ledgerHarness, FINDING);
	await ledgerHarness.ledger.append({
		type: FindingStatus.REVOKED,
		timestamp: new Date().toISOString(),
		fingerprint,
		reason,
	});
	return fingerprint;
}

async function runVerify(ledger: Ledger | null, args: string[]): Promise<void> {
	const program = new Command();
	program.exitOverride();
	program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
	const command = new Verify(program, BASE_CONFIG, makeKernel(), [], new StdoutPresenter(), ledger);
	command.register();
	await program.parseAsync(['node', 'maat', 'verify', ...args]);
}

describe('Verify command', () => {
	const ledgerHarness = new LedgerHarness();
	const consoleCapture = new ConsoleCapture();
	const exitCapture = new ExitCapture();

	beforeEach(async () => {
		await ledgerHarness.setup();
		consoleCapture.setup();
		exitCapture.setup();
	});

	afterEach(async () => {
		exitCapture.teardown();
		consoleCapture.teardown();
		await ledgerHarness.teardown();
	});

	test('exits 1 when no ledger is configured', async () => {
		await expect(runVerify(null, ['--fingerprint', 'anything'])).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('No ledger configured');
	});

	test('fails when --fingerprint is missing', async () => {
		await expect(runVerify(ledgerHarness.ledger, [])).rejects.toThrow('required option');
	});

	test('exits 1 when fingerprint is not in the ledger', async () => {
		await expect(runVerify(ledgerHarness.ledger, ['--fingerprint', 'does-not-exist'])).rejects.toThrow(
			'process.exit(1)',
		);
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('does-not-exist');
	});

	test('rejects --revoke and --reopen together before querying ledger', async () => {
		await expect(
			runVerify(ledgerHarness.ledger, ['--fingerprint', 'anything', '--revoke', '--reopen']),
		).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr.toLowerCase()).toContain('together');
	});

	test('verifies a candidate finding and persists optional reason', async () => {
		const fingerprint = await scenarioCandidate(ledgerHarness, FINDING);

		await runVerify(ledgerHarness.ledger, ['--fingerprint', fingerprint, '--reason', 'approved by team']);

		exitCapture.assertNotExited();
		expect(consoleCapture.stdout).toContain(`"${fingerprint}" verified`);
		const state = await ledgerHarness.ledger.getFindingByFingerprint(fingerprint);
		expect(state?.type).toBe(FindingStatus.OBSERVED);
		expect(state?.reason).toBe('approved by team');
	});

	test('revokes a candidate finding and persists trimmed reason', async () => {
		const fingerprint = await scenarioCandidate(ledgerHarness, FINDING);

		await runVerify(ledgerHarness.ledger, ['--fingerprint', fingerprint, '--revoke', '--reason', '  false positive  ']);

		exitCapture.assertNotExited();
		expect(consoleCapture.stdout).toContain('revoked');
		const state = await ledgerHarness.ledger.getFindingByFingerprint(fingerprint);
		expect(state?.type).toBe(FindingStatus.REVOKED);
		expect(state?.reason).toBe('false positive');
	});

	test.each([{ reasonArgs: [] }, { reasonArgs: ['--reason', '   '] }])(
		'rejects --revoke without a non-empty --reason',
		async ({ reasonArgs }) => {
			const fingerprint = await scenarioCandidate(ledgerHarness, FINDING);

			await expect(
				runVerify(ledgerHarness.ledger, ['--fingerprint', fingerprint, '--revoke', ...reasonArgs]),
			).rejects.toThrow('process.exit(1)');
			exitCapture.assertExitedWith(1);
			expect(consoleCapture.stderr).toContain('requires a reason');
			const state = await ledgerHarness.ledger.getFindingByFingerprint(fingerprint);
			expect(state?.type).toBe(FindingStatus.CANDIDATE);
		},
	);

	test('rejects verifying or revoking an observed finding', async () => {
		const fingerprint = await scenarioObserved(ledgerHarness, FINDING);

		await expect(runVerify(ledgerHarness.ledger, ['--fingerprint', fingerprint])).rejects.toThrow('process.exit(1)');
		expect(consoleCapture.stderr).toContain('already verified');

		await expect(runVerify(ledgerHarness.ledger, ['--fingerprint', fingerprint, '--revoke'])).rejects.toThrow(
			'process.exit(1)',
		);
		const state = await ledgerHarness.ledger.getFindingByFingerprint(fingerprint);
		expect(state?.type).toBe(FindingStatus.OBSERVED);
	});

	test.each([
		['revoked', (h: LedgerHarness) => seedRevokedFromCandidate(h)],
		['baselined', (h: LedgerHarness) => scenarioBaselined(h, FINDING)],
		['resolved', (h: LedgerHarness) => scenarioResolved(h, FINDING)],
	])('rejects verifying and revoking a %s finding', async (_label, seed) => {
		const fingerprint = await seed(ledgerHarness);

		await expect(runVerify(ledgerHarness.ledger, ['--fingerprint', fingerprint])).rejects.toThrow('process.exit(1)');
		expect(consoleCapture.stderr).toContain('not in a candidate state');

		await expect(runVerify(ledgerHarness.ledger, ['--fingerprint', fingerprint, '--revoke'])).rejects.toThrow(
			'process.exit(1)',
		);
	});

	test.each([
		['observed', (h: LedgerHarness) => scenarioObserved(h, FINDING)],
		['candidate', (h: LedgerHarness) => scenarioCandidate(h, FINDING)],
		['baselined', (h: LedgerHarness) => scenarioBaselined(h, FINDING)],
		['resolved', (h: LedgerHarness) => scenarioResolved(h, FINDING)],
	])('rejects --reopen on a %s finding', async (_label, seed) => {
		const fingerprint = await seed(ledgerHarness);

		await expect(runVerify(ledgerHarness.ledger, ['--fingerprint', fingerprint, '--reopen'])).rejects.toThrow(
			'process.exit(1)',
		);
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('not revoked');
	});

	test('reopens a revoked finding with a lean candidate event that restores requiresVerification', async () => {
		const fingerprint = await seedRevokedFromCandidate(ledgerHarness);

		await runVerify(ledgerHarness.ledger, [
			'--fingerprint',
			fingerprint,
			'--reopen',
			'--reason',
			'reopened for re-review',
		]);

		exitCapture.assertNotExited();
		expect(consoleCapture.stdout.toLowerCase()).toContain('reopened');

		const lastEvent = (await ledgerHarness.ledger.getAllEvents()).filter((e) => e.fingerprint === fingerprint).at(-1);
		expect(lastEvent?.type).toBe(FindingStatus.CANDIDATE);
		expect(lastEvent?.reason).toBe('reopened for re-review');
		expect(lastEvent && 'requiresVerification' in lastEvent).toBe(false);

		const state = await ledgerHarness.ledger.getFindingByFingerprint(fingerprint);
		expect(state?.type).toBe(FindingStatus.CANDIDATE);
		expect(state?.requiresVerification).toBe(true);
	});

	test('allows reopening and then re-verifying a revoked finding', async () => {
		const fingerprint = await seedRevokedFromCandidate(ledgerHarness);

		await runVerify(ledgerHarness.ledger, ['--fingerprint', fingerprint, '--reopen']);
		await runVerify(ledgerHarness.ledger, ['--fingerprint', fingerprint]);

		exitCapture.assertNotExited();
		const state = await ledgerHarness.ledger.getFindingByFingerprint(fingerprint);
		expect(state?.type).toBe(FindingStatus.OBSERVED);
	});
});
