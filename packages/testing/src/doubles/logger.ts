import { LOGGER_BRAND, type Logger } from '@maat-tools/contracts';

export type TestLogger = Logger & { readonly warnings: string[] };

export function createTestLogger(): TestLogger {
	const warnings: string[] = [];
	return {
		[LOGGER_BRAND]: true,
		warnings,
		warn(message: string) {
			warnings.push(message);
		},
	};
}
