import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FindingStatus, type LedgerEvent } from '@maat-tools/contracts';
import { FilePathLedgerStorage } from './index';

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
};

const RESOLVED: LedgerEvent = {
	entryId: 'entry-2',
	runId: 'run-1',
	type: FindingStatus.RESOLVED,
	timestamp: new Date().toISOString(),
	fingerprint: 'fp1',
	ruleId: 'rule@v1',
	instanceId: 'rule@v1',
	message: 'test finding',
	artifacts: [],
};

let dir = '';
let path = '';
let storage: FilePathLedgerStorage;

beforeEach(async () => {
	dir = join(tmpdir(), `maat-file-ledger-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	await mkdir(dir, { recursive: true });
	path = join(dir, 'ledger.ndjson');
	storage = new FilePathLedgerStorage({ path });
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('construction', () => {
	test('throws when path does not end with .ndjson', () => {
		expect(() => new FilePathLedgerStorage({ path: '/tmp/ledger.json' })).toThrow('path must end with ".ndjson"');
		expect(() => new FilePathLedgerStorage({ path: '/tmp/ledger' })).toThrow('path must end with ".ndjson"');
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
});

describe('NDJSON round-trip', () => {
	test('new storage instance reads events written by another instance', async () => {
		await storage.append(OBSERVED);
		await storage.append(RESOLVED);

		const fresh = new FilePathLedgerStorage({ path });
		expect(await fresh.readAll()).toEqual([OBSERVED, RESOLVED]);
	});
});
