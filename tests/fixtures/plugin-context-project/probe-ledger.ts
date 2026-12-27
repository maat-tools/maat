import { defineLedgerStorage } from '@maat-tools/contracts';

export default defineLedgerStorage((_config: Record<string, never>, context) => {
	context.logger.warn(`probe-ledger rootDir=${context.rootDir}`);
	return {
		readAll: async () => [],
		append: async () => {},
		appendMany: async () => {},
	};
});
