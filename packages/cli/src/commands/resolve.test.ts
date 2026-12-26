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
	scenarioRevoked,
} from '@maat-tools/testing';
import { StdoutPresenter } from '@maat-tools/utils';
import { Command } from 'commander';
import { Resolve } from './resolve';

const SAMPLE_OUTPUT: RuleOutput = {
	ruleId: 'test-rule',
	ruleIdentifier: { test: true },
	message: 'test finding',
	artifacts: [],
};

const BASE_CONFIG: MaatConfig = {
	collectors: [],
	rules: [],
};

async function runResolve(ledger: Ledger | null, args: string[]): Promise<void> {
	const program = new Command();
	program.exitOverride();
	program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
	const command = new Resolve(program, BASE_CONFIG, makeKernel(), [], new StdoutPresenter(), ledger);
	command.register();
	await program.parseAsync(['node', 'maat', 'resolve', ...args]);
}

describe('Resolve command', () => {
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
		await expect(runResolve(null, ['--fingerprint', 'anything'])).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('No ledger configured');
	});

	test('fails when --fingerprint is missing', async () => {
		await expect(runResolve(ledgerHarness.ledger, [])).rejects.toThrow('required option');
	});

	test('exits 1 when fingerprint is not in the ledger', async () => {
		await expect(runResolve(ledgerHarness.ledger, ['--fingerprint', 'does-not-exist'])).rejects.toThrow(
			'process.exit(1)',
		);
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('does-not-exist');
	});

	test('resolves an observed finding and writes a resolved event', async () => {
		const fingerprint = await scenarioObserved(ledgerHarness, SAMPLE_OUTPUT);

		await runResolve(ledgerHarness.ledger, ['--fingerprint', fingerprint]);

		exitCapture.assertNotExited();
		expect(consoleCapture.stdout).toContain(`"${fingerprint}" resolved`);
		const state = await ledgerHarness.ledger.getFindingByFingerprint(fingerprint);
		expect(state?.type).toBe(FindingStatus.RESOLVED);
	});

	test('exits 1 with warning when finding is already resolved', async () => {
		const fingerprint = await scenarioResolved(ledgerHarness, SAMPLE_OUTPUT);

		await expect(runResolve(ledgerHarness.ledger, ['--fingerprint', fingerprint])).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('already resolved');
	});

	test('exits 1 with warning when finding is revoked', async () => {
		const fingerprint = await scenarioRevoked(ledgerHarness, SAMPLE_OUTPUT);

		await expect(runResolve(ledgerHarness.ledger, ['--fingerprint', fingerprint])).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('revoked');
	});

	test('exits 1 with warning when finding is a candidate', async () => {
		const fingerprint = await scenarioCandidate(ledgerHarness, SAMPLE_OUTPUT);

		await expect(runResolve(ledgerHarness.ledger, ['--fingerprint', fingerprint])).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('candidate');
	});

	test('warns and resolves a baselined finding', async () => {
		const fingerprint = await scenarioBaselined(ledgerHarness, SAMPLE_OUTPUT);

		await runResolve(ledgerHarness.ledger, ['--fingerprint', fingerprint]);

		exitCapture.assertNotExited();
		expect(consoleCapture.stderr).toContain('baselined');
		expect(consoleCapture.stdout).toContain('resolved');
		const state = await ledgerHarness.ledger.getFindingByFingerprint(fingerprint);
		expect(state?.type).toBe(FindingStatus.RESOLVED);
	});
});
