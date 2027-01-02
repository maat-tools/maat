import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { type Classifier, type Enricher, FindingStatus, type RuleOutput, type TokenUsage } from '@maat-tools/contracts';
import type { Ledger, MaatConfig } from '@maat-tools/core';
import { generateFingerprint, Kernel } from '@maat-tools/kernel';
import {
	ConsoleCapture,
	ExitCapture,
	LedgerHarness,
	makeCollector,
	makeKernel,
	scenarioBaselined,
	scenarioCandidate,
	scenarioObserved,
	scenarioResolved,
	scenarioRevoked,
} from '@maat-tools/testing';
import { StdoutPresenter } from '@maat-tools/utils';
import { Command } from 'commander';
import { Check } from './check';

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

const VERIFY_FINDING: RuleOutput = {
	ruleId: 'verify-rule',
	ruleIdentifier: { id: 'verify-finding' },
	message: 'finding that needs verification',
	artifacts: [],
	codeHash: 'verify-hash',
};

const STRICT_CONFIG: MaatConfig = {
	check: { strict: true },
	collectors: [],
	rules: [],
};

const NON_STRICT_CONFIG: MaatConfig = {
	check: { strict: false },
	collectors: [],
	rules: [],
};

function makeVerificationKernel(
	findings: RuleOutput[],
	usages: TokenUsage[] = [{ inputTokens: 1000, outputTokens: 200, estimated: false }],
): Kernel {
	const kernel = new Kernel();
	kernel.registerCollector(makeCollector(['x']));
	const enricher: Enricher<'testFacts', 'enrichedFacts'> = {
		id: 'verify-enricher',
		needFacts: ['testFacts'] as const,
		provideFacts: ['enrichedFacts'] as const,
		enrich: async (_facts, options) => {
			for (const usage of usages) {
				options?.onTokenUsage?.(usage);
			}
			return { facts: { enrichedFacts: ['e'] } };
		},
	};
	kernel.registerEnricher(enricher);
	kernel.registerRule({
		instanceId: 'verify-rule',
		id: 'verify-rule',
		needFacts: ['enrichedFacts'] as const,
		evaluate: () => ({ findings }),
		describeArtifact: (artifact) => ({ value: String(artifact.data) }),
	});
	return kernel;
}

function makeMixedUsageKernel(findings: RuleOutput[]): Kernel {
	const kernel = new Kernel();
	kernel.registerCollector(makeCollector(['x']));
	const classifier: Classifier<'testFacts', 'otherFacts'> = {
		id: 'usage-classifier',
		needFacts: ['testFacts'] as const,
		provideFacts: ['otherFacts'] as const,
		classify: async (_facts, options) => {
			options?.onTokenUsage?.({ inputTokens: 700, outputTokens: 100, estimated: false });
			return { facts: { otherFacts: ['c'] } };
		},
	};
	const enricher: Enricher<'testFacts', 'enrichedFacts', 'otherFacts'> = {
		id: 'usage-enricher',
		needFacts: ['testFacts'] as const,
		optionalNeedFacts: ['otherFacts'] as const,
		provideFacts: ['enrichedFacts'] as const,
		enrich: async (_facts, options) => {
			options?.onTokenUsage?.({ inputTokens: 500, outputTokens: 150, estimated: true });
			return { facts: { enrichedFacts: ['e'] } };
		},
	};
	kernel.registerClassifier(classifier);
	kernel.registerEnricher(enricher);
	kernel.registerRule({
		instanceId: 'verify-rule',
		id: 'verify-rule',
		needFacts: ['enrichedFacts'] as const,
		evaluate: () => ({ findings }),
		describeArtifact: (artifact) => ({ value: String(artifact.data) }),
	});
	return kernel;
}

async function runCheck(options: {
	ledger?: Ledger | null;
	kernel?: Kernel;
	config?: MaatConfig;
	args?: string[];
}): Promise<void> {
	const program = new Command();
	program.exitOverride();
	const command = new Check(
		program,
		options.config ?? STRICT_CONFIG,
		options.kernel ?? makeKernel([FINDING_A]),
		[],
		new StdoutPresenter(),
		options.ledger ?? null,
	);
	command.register();
	await program.parseAsync(['node', 'maat', 'check', ...(options.args ?? [])]);
}

describe('Check command without ledger', () => {
	const consoleCapture = new ConsoleCapture();
	const exitCapture = new ExitCapture();

	beforeEach(() => {
		consoleCapture.setup();
		exitCapture.setup();
	});

	afterEach(() => {
		exitCapture.teardown();
		consoleCapture.teardown();
	});

	test('exits 1 in strict mode when deterministic findings are present', async () => {
		await expect(runCheck({ config: STRICT_CONFIG, kernel: makeKernel([FINDING_A]) })).rejects.toThrow(
			'process.exit(1)',
		);
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.plainText()).toContain(FINDING_A.message);
	});

	test('exits 0 in non-strict mode and summary count matches distinct fingerprints', async () => {
		await runCheck({ config: NON_STRICT_CONFIG, kernel: makeKernel([FINDING_A, FINDING_B]) });

		exitCapture.assertNotExited();
		const text = consoleCapture.plainText();
		const summary = text.match(/^(\d+) finding\(s\) detected/m);
		const fingerprints = new Set(text.match(/\b[a-f0-9]{64}\b/g) ?? []);
		expect(Number(summary?.[1])).toBe(2);
		expect(fingerprints.size).toBe(2);
	});

	test('reports success on clean codebase', async () => {
		await runCheck({ config: STRICT_CONFIG, kernel: makeKernel([]) });

		exitCapture.assertNotExited();
		expect(consoleCapture.plainText()).toContain('No findings detected');
	});

	test('exits 1 when --ledger is passed without a configured ledger, even with --silent', async () => {
		await expect(runCheck({ args: ['--silent', '--ledger'] })).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('Ledger option enabled');
	});

	test('suppresses stdout with --silent while still exiting 1 on violations', async () => {
		await expect(runCheck({ args: ['--silent'] })).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stdout.trim()).toBe('');
	});

	test('shows [Verify], real token summary, and warns when candidate findings exist without a ledger', async () => {
		await runCheck({
			config: STRICT_CONFIG,
			kernel: makeVerificationKernel([VERIFY_FINDING], [{ inputTokens: 1200, outputTokens: 250, estimated: false }]),
		});

		exitCapture.assertNotExited();
		expect(consoleCapture.plainText()).toContain('[Verify]');
		expect(consoleCapture.plainText()).toContain('LLM usage: 1,200 input / 250 output tokens');
		expect(consoleCapture.plainText()).not.toContain('(estimated)');
		expect(consoleCapture.stderr).toContain('no ledger is configured');
	});

	test('aggregates token usage across classifier and enricher and flags estimated when any call is estimated', async () => {
		await runCheck({
			config: STRICT_CONFIG,
			kernel: makeMixedUsageKernel([VERIFY_FINDING]),
		});

		exitCapture.assertNotExited();
		expect(consoleCapture.plainText()).toContain('LLM usage: 1,200 input / 250 output tokens (estimated)');
	});

	test('omits LLM usage summary when no onTokenUsage call occurs', async () => {
		await runCheck({
			config: STRICT_CONFIG,
			kernel: makeVerificationKernel([VERIFY_FINDING], []),
		});

		exitCapture.assertNotExited();
		expect(consoleCapture.plainText()).not.toContain('LLM usage:');
	});

	test('omits LLM usage summary when --silent is passed', async () => {
		await runCheck({
			config: STRICT_CONFIG,
			kernel: makeVerificationKernel([VERIFY_FINDING]),
			args: ['--silent'],
		});

		exitCapture.assertNotExited();
		expect(consoleCapture.stdout.trim()).toBe('');
	});

	test('does not emit no-ledger warning when only deterministic findings exist', async () => {
		await expect(runCheck({ config: STRICT_CONFIG, kernel: makeKernel([FINDING_A]) })).rejects.toThrow(
			'process.exit(1)',
		);
		expect(consoleCapture.stderr).not.toContain('no ledger is configured');
	});

	test('accepts --no-cache flag and runs to completion', async () => {
		await runCheck({ kernel: makeKernel([]), args: ['--no-cache'] });

		exitCapture.assertNotExited();
		expect(consoleCapture.plainText()).toContain('No findings detected');
	});
});

describe('Check command with ledger reconciliation', () => {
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

	test('seeds observed events, persists codeHash without severity, and guides user to baseline', async () => {
		const findingWithCodeHash: RuleOutput = {
			...FINDING_A,
			codeHash: 'abc123',
			severity: 'warning',
		};

		await expect(
			runCheck({
				ledger: ledgerHarness.ledger,
				kernel: makeKernel([findingWithCodeHash]),
				args: ['--ledger'],
			}),
		).rejects.toThrow('process.exit(1)');

		exitCapture.assertExitedWith(1);
		const events = await ledgerHarness.ledger.getAllEvents();
		expect(events).toHaveLength(1);
		const firstEvent = events[0];
		expect(firstEvent?.type).toBe(FindingStatus.OBSERVED);
		expect(firstEvent && 'codeHash' in firstEvent ? firstEvent.codeHash : undefined).toBe('abc123');
		expect(firstEvent && 'severity' in firstEvent).toBe(false);
		expect(`${consoleCapture.stdout}${consoleCapture.stderr}`.toLowerCase()).toContain('maat baseline');
	});

	test('is idempotent on repeated check --ledger runs', async () => {
		await expect(
			runCheck({
				ledger: ledgerHarness.ledger,
				kernel: makeKernel([FINDING_A]),
				args: ['--ledger'],
			}),
		).rejects.toThrow('process.exit(1)');
		const afterFirst = await ledgerHarness.ledger.getAllEvents();

		await expect(
			runCheck({
				ledger: ledgerHarness.ledger,
				kernel: makeKernel([FINDING_A]),
				args: ['--ledger'],
			}),
		).rejects.toThrow('process.exit(1)');
		const afterSecond = await ledgerHarness.ledger.getAllEvents();

		expect(afterSecond).toHaveLength(afterFirst.length);
	});

	test('auto-resolves observed findings that disappear while keeping candidate findings', async () => {
		const observedFp = await scenarioObserved(ledgerHarness, FINDING_A);
		const candidateFp = await scenarioCandidate(ledgerHarness, VERIFY_FINDING);

		await runCheck({
			ledger: ledgerHarness.ledger,
			kernel: makeKernel([]),
			args: ['--ledger'],
		});

		exitCapture.assertNotExited();
		expect((await ledgerHarness.ledger.getFindingByFingerprint(observedFp))?.type).toBe(FindingStatus.RESOLVED);
		expect((await ledgerHarness.ledger.getFindingByFingerprint(candidateFp))?.type).toBe(FindingStatus.CANDIDATE);
	});

	test('reports regression with reason for resolved findings that reappear and re-observes them', async () => {
		const fpA = await scenarioResolved(ledgerHarness, FINDING_A, 'fixed in previous refactor');
		const fpB = await scenarioResolved(ledgerHarness, FINDING_B);

		await expect(
			runCheck({
				ledger: ledgerHarness.ledger,
				config: NON_STRICT_CONFIG,
				kernel: makeKernel([FINDING_A, FINDING_B]),
				args: ['--ledger'],
			}),
		).rejects.toThrow('process.exit(1)');

		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('regression');
		expect(consoleCapture.stderr).toContain(fpA);
		expect(consoleCapture.stderr).toContain(fpB);
		expect(consoleCapture.stderr).toContain('fixed in previous refactor');
		expect((await ledgerHarness.ledger.getFindingByFingerprint(fpA))?.type).toBe(FindingStatus.OBSERVED);
		expect((await ledgerHarness.ledger.getFindingByFingerprint(fpB))?.type).toBe(FindingStatus.OBSERVED);
	});

	test('hides actively baselined and revoked findings', async () => {
		await scenarioBaselined(ledgerHarness, FINDING_A, 30);
		const revokedFp = await scenarioRevoked(ledgerHarness, FINDING_B, 'false positive');

		await runCheck({
			ledger: ledgerHarness.ledger,
			kernel: makeKernel([FINDING_A, FINDING_B]),
			args: ['--ledger'],
		});

		exitCapture.assertNotExited();
		expect(consoleCapture.stdout).not.toContain(revokedFp);
		expect(consoleCapture.plainText()).toContain('No findings detected');
	});

	test('auto-resolves active baseline when finding disappears', async () => {
		const fp = await scenarioBaselined(ledgerHarness, FINDING_A, 30);

		await runCheck({
			ledger: ledgerHarness.ledger,
			kernel: makeKernel([]),
			args: ['--ledger'],
		});

		exitCapture.assertNotExited();
		expect((await ledgerHarness.ledger.getFindingByFingerprint(fp))?.type).toBe(FindingStatus.RESOLVED);
	});

	test('reports expired baseline and re-observes present finding even in non-strict mode', async () => {
		const fp = await scenarioBaselined(ledgerHarness, FINDING_A, -1);

		await expect(
			runCheck({
				ledger: ledgerHarness.ledger,
				config: NON_STRICT_CONFIG,
				kernel: makeKernel([FINDING_A]),
				args: ['--ledger'],
			}),
		).rejects.toThrow('process.exit(1)');

		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('expired');
		expect(consoleCapture.stderr).toContain(fp);
		expect((await ledgerHarness.ledger.getFindingByFingerprint(fp))?.type).toBe(FindingStatus.OBSERVED);
	});

	test('reports expired baseline and auto-resolves finding that disappeared', async () => {
		const fp = await scenarioBaselined(ledgerHarness, FINDING_A, -1);

		await expect(
			runCheck({
				ledger: ledgerHarness.ledger,
				kernel: makeKernel([]),
				args: ['--ledger'],
			}),
		).rejects.toThrow('process.exit(1)');

		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('expired');
		expect(consoleCapture.stderr).toContain(fp);
		expect((await ledgerHarness.ledger.getFindingByFingerprint(fp))?.type).toBe(FindingStatus.RESOLVED);
	});

	test('stores new probabilistic finding as CANDIDATE idempotently and flags resolved regression to verify', async () => {
		const fp = generateFingerprint(VERIFY_FINDING.ruleId, VERIFY_FINDING.ruleIdentifier);

		await runCheck({
			ledger: ledgerHarness.ledger,
			kernel: makeVerificationKernel([VERIFY_FINDING]),
			args: ['--ledger'],
		});
		exitCapture.assertNotExited();
		expect((await ledgerHarness.ledger.getFindingByFingerprint(fp))?.type).toBe(FindingStatus.CANDIDATE);
		const afterFirst = await ledgerHarness.ledger.getAllEvents();

		await runCheck({
			ledger: ledgerHarness.ledger,
			kernel: makeVerificationKernel([VERIFY_FINDING]),
			args: ['--ledger'],
		});
		expect(await ledgerHarness.ledger.getAllEvents()).toHaveLength(afterFirst.length);

		await ledgerHarness.ledger.append({
			type: FindingStatus.OBSERVED,
			timestamp: new Date().toISOString(),
			fingerprint: fp,
		});
		await ledgerHarness.ledger.append({
			type: FindingStatus.RESOLVED,
			timestamp: new Date().toISOString(),
			fingerprint: fp,
		});

		await expect(
			runCheck({
				ledger: ledgerHarness.ledger,
				kernel: makeVerificationKernel([VERIFY_FINDING]),
				args: ['--ledger'],
			}),
		).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('regression to verify');
		expect(consoleCapture.stderr).toContain(fp);
	});

	test('reconciles read-only without --ledger flag', async () => {
		await scenarioBaselined(ledgerHarness, FINDING_A, 30);
		const before = await ledgerHarness.ledger.getAllEvents();

		await runCheck({
			ledger: ledgerHarness.ledger,
			kernel: makeKernel([FINDING_A]),
		});
		exitCapture.assertNotExited();
		expect(await ledgerHarness.ledger.getAllEvents()).toHaveLength(before.length);

		await scenarioResolved(ledgerHarness, FINDING_B);
		const beforeRegression = await ledgerHarness.ledger.getAllEvents();

		await expect(
			runCheck({
				ledger: ledgerHarness.ledger,
				kernel: makeKernel([FINDING_B]),
			}),
		).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr).toContain('regression');
		expect(await ledgerHarness.ledger.getAllEvents()).toHaveLength(beforeRegression.length);
	});
});
