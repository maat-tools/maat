import { isAbsolute, join } from 'node:path';
import { defineLedgerStorage, type LedgerEvent, type LedgerStorage } from '@maat-tools/contracts';
import { appendToFile, pathExists, readFileContent, resolveProjectRoot } from '@maat-tools/utils';

export type {
	FindingEvent,
	LedgerEvent,
	LedgerStorage,
} from '@maat-tools/contracts';

type FilePathLedgerOptions = {
	path: string;
};

export class FilePathLedgerStorage implements LedgerStorage {
	private readonly resolvedPath: string;

	public constructor(options: FilePathLedgerOptions) {
		if (!options.path.endsWith('.ndjson')) {
			throw new Error(`FilePathLedgerStorage: path must end with ".ndjson", got: "${options.path}"`);
		}

		this.resolvedPath = isAbsolute(options.path) ? options.path : join(resolveProjectRoot(), options.path);
	}

	public async readAll(): Promise<LedgerEvent[]> {
		const exists = await pathExists(this.resolvedPath);

		if (!exists) {
			return [];
		}

		const text = await readFileContent(this.resolvedPath, 'utf-8');

		return text.trim().length === 0
			? []
			: text
					.split('\n')
					.filter(Boolean)
					.map((line) => JSON.parse(line));
	}

	public async append(event: LedgerEvent): Promise<void> {
		try {
			await appendToFile(this.resolvedPath, `${JSON.stringify(event)}\n`, 'utf-8');
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(`FilePathLedgerStorage: failed to append event: ${message}`);
		}
	}

	public async appendMany(events: readonly LedgerEvent[]): Promise<void> {
		if (events.length === 0) {
			return;
		}

		const serialized = `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;

		try {
			await appendToFile(this.resolvedPath, serialized, 'utf-8');
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(`FilePathLedgerStorage: failed to append events: ${message}`);
		}
	}
}

declare module '@maat-tools/contracts' {
	interface LedgerStorageRegistry {
		'@maat-tools/file-ledger': FilePathLedgerOptions;
	}
}

export default defineLedgerStorage((config: FilePathLedgerOptions) => new FilePathLedgerStorage(config));
