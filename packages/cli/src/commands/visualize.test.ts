import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Insight, RuleOutput } from '@maat-tools/contracts';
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
import { Visualize } from './visualize';

const FINDING_A: RuleOutput = {
	ruleId: 'test@v1',
	ruleIdentifier: { id: 'finding-a' },
	message: 'finding a',
	artifacts: [],
};

const FINDING_B: RuleOutput = {
	ruleId: 'test@v1',
	ruleIdentifier: { id: 'finding-b' },
	message: 'finding b',
	artifacts: [],
};

const FINDING_C: RuleOutput = {
	ruleId: 'other@v1',
	ruleIdentifier: { id: 'finding-c' },
	message: 'finding c',
	artifacts: [],
};

const BASE_CONFIG: MaatConfig = {
	collectors: [],
	rules: [],
};

const ECHO_INSIGHT: Insight = {
	id: 'test/echo@v1',
	needRules: ['test@v1'],
	analyze({ findings }) {
		return [
			{
				insightId: 'test/echo@v1',
				message: `${findings.length} finding(s) observed`,
				data: { count: findings.length },
			},
		];
	},
};

async function runVisualize(ledger: Ledger | null, args: string[] = [], insights: Insight[] = []): Promise<void> {
	const program = new Command();
	program.exitOverride();
	const command = new Visualize(program, BASE_CONFIG, makeKernel(), insights, new StdoutPresenter(), ledger);
	command.register();
	await program.parseAsync(['node', 'maat', 'visualize', ...args]);
}

describe('Visualize command', () => {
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
		await expect(runVisualize(null)).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('No ledger configured');
	});

	test('prints empty ledger message when there are no findings', async () => {
		await runVisualize(ledgerHarness.ledger);
		exitCapture.assertNotExited();
		expect(consoleCapture.plainText()).toContain('No findings in the ledger.');
	});

	test.each([
		['OBSERVED (1)', (h: LedgerHarness) => scenarioObserved(h, FINDING_A)],
		['RESOLVED (1)', (h: LedgerHarness) => scenarioResolved(h, FINDING_A)],
		['BASELINED (1)', (h: LedgerHarness) => scenarioBaselined(h, FINDING_A)],
		['CANDIDATE (1)', (h: LedgerHarness) => scenarioCandidate(h, FINDING_A)],
		['REVOKED (1)', (h: LedgerHarness) => scenarioRevoked(h, FINDING_A)],
	])('renders %s section for matching finding state', async (heading, seed) => {
		await seed(ledgerHarness);

		await runVisualize(ledgerHarness.ledger);

		exitCapture.assertNotExited();
		const text = consoleCapture.plainText();
		expect(text).toContain(heading);
		expect(text).toContain(FINDING_A.message);
		if (heading === 'CANDIDATE (1)') {
			expect(text).toContain('[Verify]');
		}
	});

	test('groups findings by rule and omits empty sections', async () => {
		await scenarioObserved(ledgerHarness, FINDING_A);
		await scenarioObserved(ledgerHarness, FINDING_B);
		await scenarioObserved(ledgerHarness, FINDING_C);

		await runVisualize(ledgerHarness.ledger);

		exitCapture.assertNotExited();
		const text = consoleCapture.plainText();
		expect(text).toContain('OBSERVED (3)');
		expect(text).toContain('[test@v1] — 2 finding(s)');
		expect(text).toContain('[other@v1] — 1 finding(s)');
		expect(text).not.toContain('RESOLVED');
		expect(text).not.toContain('BASELINED');
		expect(text).not.toContain('CANDIDATE');
		expect(text).not.toContain('REVOKED');
	});

	test('filters groups and trims whitespace around names', async () => {
		await scenarioObserved(ledgerHarness, FINDING_A);
		await scenarioResolved(ledgerHarness, FINDING_B);
		await scenarioBaselined(ledgerHarness, FINDING_C);

		await runVisualize(ledgerHarness.ledger, ['--filter', ' observed , resolved ']);

		exitCapture.assertNotExited();
		const text = consoleCapture.plainText();
		expect(text).toContain('OBSERVED (1)');
		expect(text).toContain('RESOLVED (1)');
		expect(text).not.toContain('BASELINED');
	});

	test('exits 1 for an invalid --filter group name', async () => {
		await expect(runVisualize(ledgerHarness.ledger, ['--filter', 'unknown'])).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('Invalid group "unknown"');
		expect(consoleCapture.stderr).toContain('observed, baselined, resolved, candidate, revoked');
	});

	test('outputs valid grouped JSON and preserves requiresVerification on candidate findings', async () => {
		await scenarioObserved(ledgerHarness, FINDING_A);
		await scenarioResolved(ledgerHarness, FINDING_B);
		await scenarioCandidate(ledgerHarness, FINDING_C);

		await runVisualize(ledgerHarness.ledger, ['--json']);

		exitCapture.assertNotExited();
		const output = JSON.parse(consoleCapture.stdout) as {
			findings: {
				observed: unknown[];
				resolved: unknown[];
				candidate: { requiresVerification: boolean }[];
			};
		};
		expect(output.findings.observed).toHaveLength(1);
		expect(output.findings.resolved).toHaveLength(1);
		expect(output.findings.candidate).toHaveLength(1);
		expect(output.findings.candidate[0]?.requiresVerification).toBe(true);
	});

	test('filters groups in JSON mode', async () => {
		await scenarioObserved(ledgerHarness, FINDING_A);
		await scenarioResolved(ledgerHarness, FINDING_B);

		await runVisualize(ledgerHarness.ledger, ['--json', '--filter', 'observed']);

		exitCapture.assertNotExited();
		const output = JSON.parse(consoleCapture.stdout) as { findings: { observed: unknown[]; resolved?: unknown[] } };
		expect(output.findings.observed).toHaveLength(1);
		expect(output.findings.resolved).toBeUndefined();
	});

	test('omits INSIGHTS section when --insights is passed with no insights configured', async () => {
		await scenarioObserved(ledgerHarness, FINDING_A);

		await runVisualize(ledgerHarness.ledger, ['--insights'], []);

		exitCapture.assertNotExited();
		expect(consoleCapture.plainText()).not.toContain('INSIGHTS');
	});

	test('renders INSIGHTS section in text and JSON modes when insights are enabled', async () => {
		await scenarioObserved(ledgerHarness, FINDING_A);

		await runVisualize(ledgerHarness.ledger, ['--insights'], [ECHO_INSIGHT]);
		const text = consoleCapture.plainText();
		expect(text).toContain('INSIGHTS (1)');
		expect(text).toContain('test/echo@v1');
		expect(text).toContain('1 finding(s) observed');

		consoleCapture.teardown();
		consoleCapture.setup();
		await runVisualize(ledgerHarness.ledger, ['--json', '--insights'], [ECHO_INSIGHT]);
		const output = JSON.parse(consoleCapture.stdout) as { insights: { insightId: string }[] };
		expect(output.insights).toHaveLength(1);
		expect(output.insights[0]?.insightId).toBe('test/echo@v1');
	});
});
