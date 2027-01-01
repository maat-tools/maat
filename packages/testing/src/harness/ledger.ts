import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '@maat-tools/core';
import { FilePathLedgerStorage } from '@maat-tools/file-ledger';
import { createTestLogger } from '../doubles/logger';

export class LedgerHarness {
	public dir!: string;
	public path!: string;
	public storage!: FilePathLedgerStorage;
	public ledger!: Ledger;
	private readonly baseDir: string;

	public constructor(baseDir: string = tmpdir()) {
		this.baseDir = baseDir;
	}

	public async setup(): Promise<void> {
		this.dir = join(this.baseDir, `.maat-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		await mkdir(this.dir, { recursive: true });
		this.path = join(this.dir, 'ledger.ndjson');
		this.storage = new FilePathLedgerStorage({ path: this.path, rootDir: this.dir, logger: createTestLogger() });
		this.ledger = new Ledger(this.storage);
		await this.ledger.initialize();
	}

	public async teardown(): Promise<void> {
		await rm(this.dir, { recursive: true, force: true });
	}
}
