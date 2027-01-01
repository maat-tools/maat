import { resolve } from 'node:path';

const ledgerPath = process.env['MAAT_TEST_LEDGER'];

export default {
	collectors: [['@maat-tools/collector-ts', { tsConfigFilePath: resolve(import.meta.dir, 'tsconfig.json') }]],
	rules: [],
	...(ledgerPath ? { ledger: ['@maat-tools/file-ledger', { path: ledgerPath }] } : {}),
};
