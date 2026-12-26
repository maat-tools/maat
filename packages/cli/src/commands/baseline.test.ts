import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FindingStatus, type RuleOutput } from '@maat-tools/contracts';
import type { Ledger, MaatConfig } from '@maat-tools/core';
import { ConsoleCapture, ExitCapture, LedgerHarness, makeKernel, scenarioObserved } from '@maat-tools/testing';
import { StdoutPresenter } from '@maat-tools/utils';
import { Command } from 'commander';
import { Baseline } from './baseline';

const FINDING_A: RuleOutput = {
	ruleId: 'test@v1',
	ruleIdentifier: { id: 'a' },
	message: 'finding a',
	artifacts: [],
};

const FINDING_B: RuleOutput = {
	ruleId: 'test@v1',
	ruleIdentifier: { id: 'b' },
	message: 'finding b',
	artifacts: [],
};

const BASE_CONFIG: MaatConfig = {
	collectors: [],
	rules: [],
};

async function runBaseline(ledger: Ledger | null, args: string[] = []): Promise<void> {
	const program = new Command();
	program.exitOverride();
	const command = new Baseline(program, BASE_CONFIG, makeKernel(), [], new StdoutPresenter(), ledger);
	command.register();
	await program.parseAsync(['node', 'maat', 'baseline', ...args]);
}

describe('Baseline command', () => {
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
		await expect(runBaseline(null)).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('No ledger configured');
	});

	test('empty ledger logs nothing to baseline and does not exit', async () => {
		await runBaseline(ledgerHarness.ledger);
		exitCapture.assertNotExited();
		expect(consoleCapture.stdout).toContain('Nothing to baseline');
	});

	test.each([
		['abc', 'must be an integer'],
		['0', 'at least 1'],
		['91', 'at most 90'],
		['-5', 'at least 1'],
		['7.5', 'must be an integer'],
	])('rejects invalid --expires-in %s', async (value, expectedMessage) => {
		await scenarioObserved(ledgerHarness, FINDING_A);

		await expect(runBaseline(ledgerHarness.ledger, ['--expires-in', value])).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain(expectedMessage);
	});

	test('uses default 30-day expiry when --expires-in is omitted', async () => {
		await scenarioObserved(ledgerHarness, FINDING_A);

		const before = Date.now();
		await runBaseline(ledgerHarness.ledger);
		const after = Date.now();

		exitCapture.assertNotExited();
		const events = await ledgerHarness.ledger.getAllEvents();
		const baselined = events.filter((event) => event.type === FindingStatus.BASELINED);
		expect(baselined).toHaveLength(1);

		const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
		const expiresAtMs = new Date(baselined[0]?.expiresAt ?? '').getTime();
		expect(expiresAtMs).toBeGreaterThanOrEqual(before + thirtyDaysMs - 1000);
		expect(expiresAtMs).toBeLessThanOrEqual(after + thirtyDaysMs + 1000);
	});

	test('uses custom --expires-in value and prints matching date', async () => {
		await scenarioObserved(ledgerHarness, FINDING_A);

		const before = Date.now();
		await runBaseline(ledgerHarness.ledger, ['--expires-in', '7']);
		const after = Date.now();

		exitCapture.assertNotExited();
		const events = await ledgerHarness.ledger.getAllEvents();
		const baselined = events.filter((event) => event.type === FindingStatus.BASELINED);
		expect(baselined).toHaveLength(1);

		const expiresAt = baselined[0]?.expiresAt ?? '';
		const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
		const expiresAtMs = new Date(expiresAt).getTime();
		expect(expiresAtMs).toBeGreaterThanOrEqual(before + sevenDaysMs - 1000);
		expect(expiresAtMs).toBeLessThanOrEqual(after + sevenDaysMs + 1000);
		expect(consoleCapture.stdout).toContain(expiresAt.slice(0, 10));
	});

	test('assigns the exact same expiresAt to all baselined findings', async () => {
		await scenarioObserved(ledgerHarness, FINDING_A);
		await scenarioObserved(ledgerHarness, FINDING_B);

		await runBaseline(ledgerHarness.ledger, ['--expires-in', '15']);

		exitCapture.assertNotExited();
		const events = await ledgerHarness.ledger.getAllEvents();
		const baselined = events.filter((event) => event.type === FindingStatus.BASELINED);
		expect(baselined).toHaveLength(2);
		expect(new Set(baselined.map((event) => event.expiresAt)).size).toBe(1);
		expect(consoleCapture.stdout).toContain('Baselined 2 finding(s)');
	});

	test('second baseline run is a no-op and preserves existing expiry', async () => {
		await scenarioObserved(ledgerHarness, FINDING_A);

		await runBaseline(ledgerHarness.ledger, ['--expires-in', '7']);
		const firstExpiries = (await ledgerHarness.ledger.getAllEvents())
			.filter((event) => event.type === FindingStatus.BASELINED)
			.map((event) => event.expiresAt);

		await runBaseline(ledgerHarness.ledger, ['--expires-in', '60']);

		exitCapture.assertNotExited();
		expect(consoleCapture.stdout).toContain('Nothing to baseline');
		const secondExpiries = (await ledgerHarness.ledger.getAllEvents())
			.filter((event) => event.type === FindingStatus.BASELINED)
			.map((event) => event.expiresAt);
		expect(secondExpiries).toEqual(firstExpiries);
	});
});
