import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { ConsoleCapture, ExitCapture } from '@maat-tools/testing';
import { MaatCLI } from './cli';

const NO_COLLECTORS_CONFIG = resolve(
	import.meta.dir,
	'../../../tests/fixtures/sample-project/maat.config.nocollectors.ts',
);
const NO_RULES_CONFIG = resolve(import.meta.dir, '../../../tests/fixtures/sample-project/maat.config.norules.ts');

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
