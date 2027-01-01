import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalCache } from './cache';

const DAY_MS = 24 * 60 * 60 * 1000;
const tmpDirs: string[] = [];

function makeRootDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'maat-cache-test-'));
	tmpDirs.push(dir);
	return dir;
}

function readRawJson(path: string): unknown {
	return JSON.parse(readFileSync(path, 'utf-8'));
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe('LocalCache', () => {
	test('throws when constructed without a cache path', () => {
		expect(() => new LocalCache({ cachePath: '', rootDir: makeRootDir() })).toThrow('Cache path must be provided');
	});

	test('writes and reads back a JSON entry under rootDir wrapped in an envelope', async () => {
		const rootDir = makeRootDir();
		const cache = new LocalCache({ cachePath: 'ns', rootDir });
		await cache.writeCacheEntry('dir', 'a.json', { score: 1 });

		const rawPath = join(rootDir, '.maat', 'cache', 'ns', 'dir', 'a.json');
		expect(existsSync(rawPath)).toBe(true);

		const envelope = readRawJson(rawPath);
		expect(envelope).toMatchObject({
			createdAt: expect.any(Number),
			lastAccessedAt: expect.any(Number),
			data: { score: 1 },
		});
		expect(await cache.readCacheEntry<{ score: number }>('dir/a.json')).toEqual({ score: 1 });
	});

	test('returns null when reading a missing entry', async () => {
		const cache = new LocalCache({ cachePath: 'ns', rootDir: makeRootDir() });
		expect(await cache.readCacheEntry('nope.json')).toBeNull();
	});

	test('returns null for corrupt JSON and legacy non-envelope JSON', async () => {
		const rootDir = makeRootDir();
		const cache = new LocalCache({ cachePath: 'ns', rootDir });
		const dir = join(rootDir, '.maat', 'cache', 'ns', 'd');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'corrupt.json'), '{not-json');
		writeFileSync(join(dir, 'legacy-array.json'), JSON.stringify([1, 2, 3]));
		writeFileSync(join(dir, 'legacy-obj.json'), JSON.stringify({ score: 1 }));

		expect(await cache.readCacheEntry('d/corrupt.json')).toBeNull();
		expect(await cache.readCacheEntry('d/legacy-array.json')).toBeNull();
		expect(await cache.readCacheEntry('d/legacy-obj.json')).toBeNull();
	});

	test('readCacheEntry touches lastAccessedAt only when touch is true and interval elapsed', async () => {
		const rootDir = makeRootDir();
		const cache = new LocalCache({ cachePath: 'ns', rootDir });
		const dir = join(rootDir, '.maat', 'cache', 'ns', 'd');
		const filePath = join(dir, 'entry.json');
		mkdirSync(dir, { recursive: true });

		const createdAt = 1_000_000;
		const oldAccess = createdAt + DAY_MS;
		writeFileSync(filePath, JSON.stringify({ createdAt, lastAccessedAt: oldAccess, data: { ok: true } }));

		expect(await cache.readCacheEntry<{ ok: boolean }>('d/entry.json', { now: oldAccess + 2 * DAY_MS })).toEqual({
			ok: true,
		});
		expect(readRawJson(filePath)).toEqual({ createdAt, lastAccessedAt: oldAccess, data: { ok: true } });

		expect(
			await cache.readCacheEntry<{ ok: boolean }>('d/entry.json', { touch: true, now: oldAccess + DAY_MS - 1 }),
		).toEqual({
			ok: true,
		});
		expect(readRawJson(filePath)).toEqual({ createdAt, lastAccessedAt: oldAccess, data: { ok: true } });

		const refreshedAt = oldAccess + DAY_MS;
		expect(await cache.readCacheEntry<{ ok: boolean }>('d/entry.json', { touch: true, now: refreshedAt })).toEqual({
			ok: true,
		});
		expect(readRawJson(filePath)).toEqual({ createdAt, lastAccessedAt: refreshedAt, data: { ok: true } });
	});

	test('pruneExpiredEntries deletes expired and invalid entries in sliding mode', async () => {
		const rootDir = makeRootDir();
		const cache = new LocalCache({ cachePath: 'ns', rootDir });
		const dir = join(rootDir, '.maat', 'cache', 'ns', 'd');
		mkdirSync(dir, { recursive: true });

		const now = 30 * DAY_MS;
		writeFileSync(
			join(dir, 'recent.json'),
			JSON.stringify({ createdAt: now - 20 * DAY_MS, lastAccessedAt: now - 5 * DAY_MS, data: 'keep' }),
		);
		writeFileSync(
			join(dir, 'expired.json'),
			JSON.stringify({ createdAt: now - 20 * DAY_MS, lastAccessedAt: now - 15 * DAY_MS, data: 'drop' }),
		);
		writeFileSync(join(dir, 'legacy.json'), JSON.stringify(['old']));
		writeFileSync(join(dir, 'corrupt.json'), '{bad');

		await cache.pruneExpiredEntries('d', { maxAgeMs: 14 * DAY_MS, mode: 'sliding', now });

		expect(await cache.getFileList('d')).toEqual(['recent.json']);
	});

	test('pruneExpiredEntries uses createdAt in absolute mode even when lastAccessedAt is fresh', async () => {
		const rootDir = makeRootDir();
		const cache = new LocalCache({ cachePath: 'ns', rootDir });
		const dir = join(rootDir, '.maat', 'cache', 'ns', 'd');
		mkdirSync(dir, { recursive: true });

		const now = 40 * DAY_MS;
		writeFileSync(
			join(dir, 'fresh.json'),
			JSON.stringify({ createdAt: now - 10 * DAY_MS, lastAccessedAt: now, data: 'keep' }),
		);
		writeFileSync(
			join(dir, 'old-created.json'),
			JSON.stringify({ createdAt: now - 31 * DAY_MS, lastAccessedAt: now, data: 'drop' }),
		);

		await cache.pruneExpiredEntries('d', { maxAgeMs: 30 * DAY_MS, mode: 'absolute', now });

		expect(await cache.getFileList('d')).toEqual(['fresh.json']);
	});

	test('lists the files in a directory', async () => {
		const cache = new LocalCache({ cachePath: 'ns', rootDir: makeRootDir() });
		await cache.writeCacheEntry('d', 'a.json', 1);
		await cache.writeCacheEntry('d', 'b.json', 2);
		expect((await cache.getFileList('d')).sort()).toEqual(['a.json', 'b.json']);
	});

	test('returns an empty array for a missing directory', async () => {
		const cache = new LocalCache({ cachePath: 'ns', rootDir: makeRootDir() });
		expect(await cache.getFileList('missing')).toEqual([]);
	});

	test('deleteEntry removes an existing file', async () => {
		const cache = new LocalCache({ cachePath: 'ns', rootDir: makeRootDir() });
		await cache.writeCacheEntry('d', 'a.json', 1);
		await cache.deleteEntry('d/a.json');
		expect(await cache.readCacheEntry('d/a.json')).toBeNull();
	});

	test('deleteEntry succeeds silently when the file does not exist', async () => {
		const cache = new LocalCache({ cachePath: 'ns', rootDir: makeRootDir() });
		await expect(cache.deleteEntry('missing.json')).resolves.toBeUndefined();
	});
});
