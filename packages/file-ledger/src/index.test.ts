import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FindingStatus, type LedgerEvent, LOGGER_BRAND, type Logger } from '@maat-tools/contracts';
import { pathExists } from '@maat-tools/utils';
import { FilePathLedgerStorage } from './index';

const TEN_MEGABYTES = 10 * 1024 * 1024;

function makeTestLogger(): Logger & { readonly warnings: string[] } {
	const warnings: string[] = [];
	return {
		[LOGGER_BRAND]: true,
		warnings,
		warn(message: string) {
			warnings.push(message);
		},
	};
}

const OBSERVED: LedgerEvent = {
	entryId: 'entry-1',
	runId: 'run-1',
	type: FindingStatus.OBSERVED,
	timestamp: new Date().toISOString(),
	fingerprint: 'fp1',
	ruleId: 'rule@v1',
	instanceId: 'rule@v1',
	message: 'test finding',
	artifacts: [],
	requiresVerification: false,
};

const RESOLVED: LedgerEvent = {
	entryId: 'entry-2',
	runId: 'run-1',
	type: FindingStatus.RESOLVED,
	timestamp: new Date().toISOString(),
	fingerprint: 'fp1',
};

let dir = '';
let siblingDir = '';
let path = '';
let storage: FilePathLedgerStorage;

beforeEach(async () => {
	const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
	dir = join(tmpdir(), `maat-file-ledger-test-${suffix}`);
	siblingDir = `${dir}-extra`;
	await mkdir(dir, { recursive: true });
	path = join(dir, 'ledger.ndjson');
	storage = new FilePathLedgerStorage({ path, rootDir: dir });
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
	await rm(siblingDir, { recursive: true, force: true });
});

describe('construction', () => {
	test('throws when path does not end with .ndjson', () => {
		expect(() => new FilePathLedgerStorage({ path: join(dir, 'ledger.json'), rootDir: dir })).toThrow(
			'path must end with ".ndjson"',
		);
		expect(() => new FilePathLedgerStorage({ path: join(dir, 'ledger'), rootDir: dir })).toThrow(
			'path must end with ".ndjson"',
		);
	});

	test('rejects relative path traversing outside rootDir', () => {
		expect(() => new FilePathLedgerStorage({ path: '../outside.ndjson', rootDir: dir })).toThrow();
	});

	test('rejects absolute path in sibling directory sharing rootDir prefix', async () => {
		await mkdir(siblingDir, { recursive: true });
		const siblingPath = join(siblingDir, 'ledger.ndjson');
		expect(() => new FilePathLedgerStorage({ path: siblingPath, rootDir: dir })).toThrow();
	});

	test('rejects symlinked intermediate directory', async () => {
		await mkdir(siblingDir, { recursive: true });
		const linkedDir = join(dir, 'linked-dir');
		await symlink(siblingDir, linkedDir);
		const targetPath = join(linkedDir, 'ledger.ndjson');
		expect(() => new FilePathLedgerStorage({ path: targetPath, rootDir: dir })).toThrow();
	});

	test('rejects symlinked target .ndjson file', async () => {
		await mkdir(siblingDir, { recursive: true });
		const realFile = join(siblingDir, 'real.ndjson');
		await writeFile(realFile, '', 'utf-8');
		const linkedFile = join(dir, 'linked.ndjson');
		await symlink(realFile, linkedFile);
		expect(() => new FilePathLedgerStorage({ path: linkedFile, rootDir: dir })).toThrow();
	});

	test('resolves relative path against rootDir instead of process.cwd()', async () => {
		const relativeStorage = new FilePathLedgerStorage({ path: './maat-ledger.ndjson', rootDir: dir });
		await relativeStorage.append(OBSERVED);
		expect(await pathExists(join(dir, 'maat-ledger.ndjson'))).toBe(true);
		expect(await pathExists(join(process.cwd(), 'maat-ledger.ndjson'))).toBe(false);
	});
});

describe('readAll and append', () => {
	test('returns empty array when file does not exist', async () => {
		expect(await storage.readAll()).toEqual([]);
	});

	test('appends and reads back a single event', async () => {
		await storage.append(OBSERVED);
		expect(await storage.readAll()).toEqual([OBSERVED]);
	});

	test('appendMany writes multiple events in order and ignores empty array', async () => {
		await storage.appendMany([]);
		expect(await storage.readAll()).toEqual([]);

		await storage.appendMany([OBSERVED, RESOLVED]);
		expect(await storage.readAll()).toEqual([OBSERVED, RESOLVED]);
	});

	test('throws with file path, exact 1-based line number, and parse reason on corrupted JSON', async () => {
		const content = [JSON.stringify(OBSERVED), '', JSON.stringify(RESOLVED), '{not-valid-json'].join('\n');
		await writeFile(path, content, 'utf-8');

		let caught: Error | undefined;
		try {
			await storage.readAll();
		} catch (error) {
			caught = error instanceof Error ? error : new Error(String(error));
		}

		expect(caught).toBeDefined();
		expect(caught?.message).toContain(path);
		expect(caught?.message).toContain('4');
		expect(caught?.message.toLowerCase()).toContain('json');
	});
});

describe('size warnings', () => {
	test('warns on construction when file already exceeds 10 MB', async () => {
		const oversizedBytes = TEN_MEGABYTES + 1;
		await writeFile(path, Buffer.alloc(oversizedBytes, 0x20));
		const logger = makeTestLogger();

		new FilePathLedgerStorage({ path, rootDir: dir, logger });

		expect(logger.warnings).toHaveLength(1);
		expect(logger.warnings[0]).toContain(path);
		expect(logger.warnings[0]).toContain(String(oversizedBytes));
	});

	test('warns after append crosses 10 MB', async () => {
		const initialBytes = TEN_MEGABYTES - 10;
		await writeFile(path, Buffer.alloc(initialBytes, 0x20));
		const logger = makeTestLogger();
		const sizedStorage = new FilePathLedgerStorage({ path, rootDir: dir, logger });

		expect(logger.warnings).toHaveLength(0);

		await sizedStorage.append(OBSERVED);

		expect(logger.warnings).toHaveLength(1);
		expect(logger.warnings[0]).toContain(path);
		expect(logger.warnings[0]).toContain(String(initialBytes + JSON.stringify(OBSERVED).length + 1));
	});

	test('warns after appendMany crosses 10 MB', async () => {
		const initialBytes = TEN_MEGABYTES - 10;
		await writeFile(path, Buffer.alloc(initialBytes, 0x20));
		const logger = makeTestLogger();
		const sizedStorage = new FilePathLedgerStorage({ path, rootDir: dir, logger });

		expect(logger.warnings).toHaveLength(0);

		await sizedStorage.appendMany([OBSERVED, RESOLVED]);

		const serializedLength = `${JSON.stringify(OBSERVED)}\n${JSON.stringify(RESOLVED)}\n`.length;
		expect(logger.warnings).toHaveLength(1);
		expect(logger.warnings[0]).toContain(path);
		expect(logger.warnings[0]).toContain(String(initialBytes + serializedLength));
	});

	test('does not warn when file stays below 10 MB', async () => {
		const logger = makeTestLogger();
		const sizedStorage = new FilePathLedgerStorage({ path, rootDir: dir, logger });

		await sizedStorage.append(OBSERVED);
		await sizedStorage.appendMany([RESOLVED]);

		expect(logger.warnings).toHaveLength(0);
	});
});

describe('NDJSON round-trip', () => {
	test('new storage instance reads events written by another instance', async () => {
		await storage.append(OBSERVED);
		await storage.append(RESOLVED);

		const fresh = new FilePathLedgerStorage({ path, rootDir: dir });
		expect(await fresh.readAll()).toEqual([OBSERVED, RESOLVED]);
	});
});
