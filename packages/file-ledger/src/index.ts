import { lstatSync, type Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { defineLedgerStorage, type LedgerEvent, type LedgerStorage, type Logger } from '@maat-tools/contracts';
import { appendToFile, pathExists, readFileContent } from '@maat-tools/utils';

export type {
	FindingEvent,
	LedgerEvent,
	LedgerStorage,
} from '@maat-tools/contracts';

const DEFAULT_MAX_SIZE_BYTES = 10 * 1024 * 1024;

export type FilePathLedgerConfig = {
	path: string;
};

export type FilePathLedgerOptions = {
	path: string;
	rootDir: string;
	logger?: Logger;
	maxSizeBytes?: number;
};

function resolveValidatedLedgerPath(rawPath: string, rootDir: string): { resolvedPath: string; targetStats?: Stats } {
	if (!rawPath.endsWith('.ndjson')) {
		throw new Error(`FilePathLedgerStorage: path must end with ".ndjson", got: "${rawPath}"`);
	}

	const resolvedRoot = resolve(rootDir);
	const resolvedPath = resolve(resolvedRoot, rawPath);
	const rel = relative(resolvedRoot, resolvedPath);

	if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
		throw new Error(`FilePathLedgerStorage: path "${rawPath}" resolves outside rootDir "${resolvedRoot}"`);
	}

	const segments = rel.split(sep);
	let current = resolvedRoot;
	let targetStats: Stats | undefined;

	for (const [index, segment] of segments.entries()) {
		current = join(current, segment);
		const stats = lstatSync(current, { throwIfNoEntry: false });

		if (!stats) {
			break;
		}

		if (stats.isSymbolicLink()) {
			throw new Error(`FilePathLedgerStorage: symlink path is not allowed: "${current}"`);
		}

		if (index === segments.length - 1) {
			targetStats = stats;
		}
	}

	return { resolvedPath, targetStats };
}

export class FilePathLedgerStorage implements LedgerStorage {
	private readonly resolvedPath: string;
	private readonly logger?: Logger;
	private readonly maxSizeBytes: number;

	public constructor(options: FilePathLedgerOptions) {
		const { resolvedPath, targetStats } = resolveValidatedLedgerPath(options.path, options.rootDir);

		this.resolvedPath = resolvedPath;
		this.logger = options.logger;
		this.maxSizeBytes = options.maxSizeBytes ?? DEFAULT_MAX_SIZE_BYTES;

		if (targetStats) {
			this.warnIfOversized(targetStats.size);
		}
	}

	public async readAll(): Promise<LedgerEvent[]> {
		const exists = await pathExists(this.resolvedPath);

		if (!exists) {
			return [];
		}

		const text = await readFileContent(this.resolvedPath, 'utf-8');
		const events: LedgerEvent[] = [];
		const lines = text.split('\n');

		for (const [index, line] of lines.entries()) {
			if (line.trim().length === 0) {
				continue;
			}

			try {
				events.push(JSON.parse(line));
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				throw new Error(
					`FilePathLedgerStorage: invalid JSON in "${this.resolvedPath}" at line ${index + 1}: ${message}`,
				);
			}
		}

		return events;
	}

	public async append(event: LedgerEvent): Promise<void> {
		try {
			await appendToFile(this.resolvedPath, `${JSON.stringify(event)}\n`, 'utf-8');
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(`FilePathLedgerStorage: failed to append event: ${message}`);
		}

		await this.checkFileSize();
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

		await this.checkFileSize();
	}

	private async checkFileSize(): Promise<void> {
		const stats = await stat(this.resolvedPath);
		this.warnIfOversized(stats.size);
	}

	private warnIfOversized(size: number): void {
		if (size > this.maxSizeBytes) {
			this.logger?.warn(
				`FilePathLedgerStorage: ledger file "${this.resolvedPath}" exceeds max size (${size} bytes > ${this.maxSizeBytes} bytes)`,
			);
		}
	}
}

declare module '@maat-tools/contracts' {
	interface LedgerStorageRegistry {
		'@maat-tools/file-ledger': FilePathLedgerConfig;
	}
}

export default defineLedgerStorage(
	(config: FilePathLedgerConfig, context) =>
		new FilePathLedgerStorage({ ...config, rootDir: context.rootDir, logger: context.logger }),
);
