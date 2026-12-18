import { resolve } from 'node:path';
import { TSCollector } from '@maat-tools/collector-ts';
import { defineRule } from '@maat-tools/contracts';

const ledgerPath = process.env['MAAT_TEST_LEDGER'];

const severityCodeHashRule = defineRule(() => ({
	instanceId: 'severity-codehash-rule',
	id: 'severity-codehash-rule',
	needFacts: ['constants'] as const,
	evaluate: () => ({
		findings: [
			{
				ruleId: 'severity-codehash-rule',
				ruleIdentifier: { id: 'item' },
				message: 'warning with codeHash',
				artifacts: [],
				severity: 'warning',
				codeHash: 'abc123',
			},
		],
	}),
	describeArtifact: () => ({}),
}));

export default {
	check: { strict: false },
	collectors: [new TSCollector({ tsConfigFilePath: resolve(import.meta.dir, 'tsconfig.json') })],
	rules: [severityCodeHashRule()],
	...(ledgerPath ? { ledger: ['@maat-tools/file-ledger', { path: ledgerPath }] } : {}),
};
