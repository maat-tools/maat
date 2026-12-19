import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { runCli, stripAnsi } from '@maat-tools/testing';

const BUNDLE_CONFIG = resolve(import.meta.dir, '../fixtures/rule-bundle-project/maat.config.ts');

describe('maat check — RuleBundle unwrapping', () => {
	test('unwraps RuleBundle from MaatConfig.rules and runs classifier, enricher, and rule in phase order', () => {
		const result = runCli(['check'], { config: BUNDLE_CONFIG });
		const output = stripAnsi(result.stdout);

		expect(result.exitCode).toBe(0);
		expect(output).toContain('bundle: enriched:classified:raw-item');
		expect(output).toContain('[Verify]');
	});
});
