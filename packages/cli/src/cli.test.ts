import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConsoleCapture, ExitCapture } from '@maat-tools/testing';
import { MaatCLI } from './cli';

const SAMPLE_DIR = resolve(import.meta.dir, '../../../tests/fixtures/sample-project');
const SAMPLE_CONFIG = resolve(SAMPLE_DIR, 'maat.config.ts');
const NO_COLLECTORS_CONFIG = resolve(SAMPLE_DIR, 'maat.config.nocollectors.ts');
const NO_RULES_CONFIG = resolve(SAMPLE_DIR, 'maat.config.norules.ts');
const PLUGIN_CONTEXT_DIR = resolve(import.meta.dir, '../../../tests/fixtures/plugin-context-project');
const PLUGIN_CONTEXT_CONFIG = resolve(PLUGIN_CONTEXT_DIR, 'maat.config.ts');
const DUPLICATE_RULE_DIR = resolve(import.meta.dir, '../../../tests/fixtures/duplicate-rule-project');
const DUPLICATE_RULE_DISTINCT_CONFIG = resolve(DUPLICATE_RULE_DIR, 'maat.config.distinct.ts');
const DUPLICATE_RULE_SAME_CONFIG = resolve(DUPLICATE_RULE_DIR, 'maat.config.duplicate.ts');

describe('MaatCLI bootstrap guards', () => {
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

	test('exits 1 when config has no collectors', async () => {
		const cli = new MaatCLI();
		await expect(cli.run(['node', 'maat', 'check', '--config', NO_COLLECTORS_CONFIG])).rejects.toThrow(
			'process.exit(1)',
		);
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr.toLowerCase()).toContain('no collectors');
	});

	test('exits 1 when config has no rules', async () => {
		const cli = new MaatCLI();
		await expect(cli.run(['node', 'maat', 'check', '--config', NO_RULES_CONFIG])).rejects.toThrow('process.exit(1)');
		exitCapture.assertExitedWith(1);
		expect(consoleCapture.stderr.toLowerCase()).toContain('no rules');
	});
});

describe('MaatCLI plugin context', () => {
	const consoleCapture = new ConsoleCapture();

	beforeEach(() => {
		consoleCapture.setup();
	});

	afterEach(() => {
		consoleCapture.teardown();
	});

	test('passes the config directory as rootDir and a logger that warns on stderr', async () => {
		const cli = new MaatCLI();
		await cli.run(['node', 'maat', 'check', '--config', PLUGIN_CONTEXT_CONFIG]);
		expect(consoleCapture.stderr).toContain(`probe-collector rootDir=${PLUGIN_CONTEXT_DIR}`);
		expect(consoleCapture.stderr).toContain(`probe-classifier rootDir=${PLUGIN_CONTEXT_DIR}`);
		expect(consoleCapture.stderr).toContain(`probe-enricher rootDir=${PLUGIN_CONTEXT_DIR}`);
		expect(consoleCapture.stderr).toContain(`probe-ledger rootDir=${PLUGIN_CONTEXT_DIR}`);
	});

	test('logger stays silent with --silent', async () => {
		const cli = new MaatCLI();
		await cli.run(['node', 'maat', 'check', '--silent', '--config', PLUGIN_CONTEXT_CONFIG]);
		expect(consoleCapture.stderr).not.toContain('probe-collector');
		expect(consoleCapture.stderr).not.toContain('probe-classifier');
		expect(consoleCapture.stderr).not.toContain('probe-enricher');
		expect(consoleCapture.stderr).not.toContain('probe-ledger');
	});

	test('logger stays silent with --json', async () => {
		const cli = new MaatCLI();
		await cli.run(['node', 'maat', 'visualize', '--json', '--config', PLUGIN_CONTEXT_CONFIG]);
		expect(consoleCapture.stderr).not.toContain('probe-collector');
		expect(consoleCapture.stderr).not.toContain('probe-classifier');
		expect(consoleCapture.stderr).not.toContain('probe-enricher');
		expect(consoleCapture.stderr).not.toContain('probe-ledger');
	});
});

describe('MaatCLI duplicate rule plugin modules', () => {
	const consoleCapture = new ConsoleCapture();

	beforeEach(() => {
		consoleCapture.setup();
	});

	afterEach(() => {
		consoleCapture.teardown();
	});

	test('registers both rule instances when the same module produces distinct instanceIds', async () => {
		const cli = new MaatCLI();
		await cli.run(['node', 'maat', 'check', '--config', DUPLICATE_RULE_DISTINCT_CONFIG]);
		expect(consoleCapture.stdout).toContain('ran probe-rule-a');
		expect(consoleCapture.stdout).toContain('ran probe-rule-b');
	});

	test('throws duplicate instanceId error from Kernel when the same module produces identical instanceIds', async () => {
		const cli = new MaatCLI();
		await expect(cli.run(['node', 'maat', 'check', '--config', DUPLICATE_RULE_SAME_CONFIG])).rejects.toThrow(
			'Rule with instanceId "probe-rule-same" is already registered',
		);
	});
});

describe('MaatCLI relative ledger path', () => {
	const consoleCapture = new ConsoleCapture();
	const exitCapture = new ExitCapture();
	const relativeDirName = '.maat-test-relative';
	const relativeLedger = `./${relativeDirName}/maat-ledger.ndjson`;
	const previousLedgerEnv = process.env.MAAT_TEST_LEDGER;

	beforeEach(() => {
		consoleCapture.setup();
		exitCapture.setup();
		process.env.MAAT_TEST_LEDGER = relativeLedger;
	});

	afterEach(() => {
		if (previousLedgerEnv === undefined) {
			delete process.env.MAAT_TEST_LEDGER;
		} else {
			process.env.MAAT_TEST_LEDGER = previousLedgerEnv;
		}
		exitCapture.teardown();
		consoleCapture.teardown();
		rmSync(resolve(SAMPLE_DIR, relativeDirName), { recursive: true, force: true });
		rmSync(resolve(process.cwd(), relativeDirName), { recursive: true, force: true });
	});

	test('resolves relative ledger path against config rootDir instead of process.cwd()', async () => {
		const cli = new MaatCLI();
		await expect(cli.run(['node', 'maat', 'check', '--config', SAMPLE_CONFIG, '--ledger'])).rejects.toThrow(
			'process.exit(1)',
		);
		expect(existsSync(resolve(SAMPLE_DIR, relativeDirName, 'maat-ledger.ndjson'))).toBe(true);
		expect(existsSync(resolve(process.cwd(), relativeDirName, 'maat-ledger.ndjson'))).toBe(false);
	});
});
