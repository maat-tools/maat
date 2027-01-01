import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveProjectRoot } from './file-system/file-system';

const DEFAULT_TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000;

type CacheEnvelope = {
	createdAt: number;
	lastAccessedAt: number;
	data: unknown;
};

function isCacheEnvelope(value: unknown): value is CacheEnvelope {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		'createdAt' in value &&
		typeof value.createdAt === 'number' &&
		Number.isFinite(value.createdAt) &&
		'lastAccessedAt' in value &&
		typeof value.lastAccessedAt === 'number' &&
		Number.isFinite(value.lastAccessedAt) &&
		'data' in value
	);
}

export class LocalCache {
	private readonly namespace: string;
	private readonly rootDir: string | undefined;
	private resolvedCachePath: string | null = null;

	public constructor({ cachePath, rootDir }: { cachePath: string; rootDir?: string }) {
		if (!cachePath) {
			throw new Error('Cache path must be provided');
		}
		this.namespace = cachePath;
		this.rootDir = rootDir;
	}

	private get cachePath(): string {
		this.resolvedCachePath ??= join(this.rootDir ?? resolveProjectRoot(), '.maat', 'cache', this.namespace);

		return this.resolvedCachePath;
	}

	public async readCacheEntry<T>(
		file: string,
		options?: { touch?: boolean; touchIntervalMs?: number; now?: number },
	): Promise<T | null> {
		const filePath = join(this.cachePath, file);
		const envelope = await this.readEnvelope(filePath);
		if (!envelope) {
			return null;
		}

		const now = options?.now ?? Date.now();
		const touchIntervalMs = options?.touchIntervalMs ?? DEFAULT_TOUCH_INTERVAL_MS;
		if (options?.touch === true && now - envelope.lastAccessedAt >= touchIntervalMs) {
			const updated: CacheEnvelope = {
				createdAt: envelope.createdAt,
				lastAccessedAt: now,
				data: envelope.data,
			};
			await writeFile(filePath, JSON.stringify(updated), 'utf-8');
		}

		return envelope.data as T;
	}

	public async writeCacheEntry<T>(dir: string, file: string, value: T): Promise<void> {
		const dirPath = join(this.cachePath, dir);
		const now = Date.now();
		const envelope: CacheEnvelope = {
			createdAt: now,
			lastAccessedAt: now,
			data: value,
		};
		await mkdir(dirPath, { recursive: true });
		await writeFile(join(dirPath, file), JSON.stringify(envelope), 'utf-8');
	}

	public async pruneExpiredEntries(
		dir: string,
		options: { maxAgeMs: number; mode: 'sliding' | 'absolute'; now?: number },
	): Promise<void> {
		const files = await this.getFileList(dir);
		const now = options.now ?? Date.now();
		const cutoff = now - options.maxAgeMs;

		for (const file of files) {
			const relativePath = join(dir, file);
			const envelope = await this.readEnvelope(join(this.cachePath, relativePath));
			if (!envelope) {
				await this.deleteEntry(relativePath);
				continue;
			}

			const timestamp = options.mode === 'sliding' ? envelope.lastAccessedAt : envelope.createdAt;
			if (timestamp < cutoff) {
				await this.deleteEntry(relativePath);
			}
		}
	}

	private async readEnvelope(filePath: string): Promise<CacheEnvelope | null> {
		try {
			const content = await readFile(filePath, 'utf-8');
			const parsed: unknown = JSON.parse(content);
			if (!isCacheEnvelope(parsed)) {
				return null;
			}
			return parsed;
		} catch {
			return null;
		}
	}

	public async getFileList(dir: string): Promise<string[]> {
		try {
			return await readdir(join(this.cachePath, dir));
		} catch {
			return [];
		}
	}

	public async deleteEntry(file: string): Promise<void> {
		try {
			await unlink(join(this.cachePath, file));
		} catch {
			// File already deleted or doesn't exist - that's fine
		}
	}
}
