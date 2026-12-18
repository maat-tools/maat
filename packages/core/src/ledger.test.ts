import { describe, expect, test } from 'bun:test';
import { FindingStatus, type LedgerEvent, type LedgerEventInput, type LedgerStorage } from '@maat-tools/contracts';
import { Ledger } from './index';

class InMemoryLedgerStorage implements LedgerStorage {
	public readonly events: LedgerEvent[] = [];
	public appendCalls = 0;
	public appendManyCalls = 0;
	public initializeCalls = 0;

	public initialize?: () => Promise<void>;

	public constructor(initialEvents: LedgerEvent[] = [], withInitialize = false) {
		this.events.push(...initialEvents);
		if (withInitialize) {
			this.initialize = async () => {
				this.initializeCalls += 1;
			};
		}
	}

	public async readAll(): Promise<LedgerEvent[]> {
		return [...this.events];
	}

	public async append(event: LedgerEvent): Promise<void> {
		this.appendCalls += 1;
		this.events.push(event);
	}

	public async appendMany(events: readonly LedgerEvent[]): Promise<void> {
		this.appendManyCalls += 1;
		this.events.push(...events);
	}
}

const OBSERVED: LedgerEventInput = {
	type: FindingStatus.OBSERVED,
	timestamp: '2026-01-01T00:00:00.000Z',
	fingerprint: 'fp1',
	ruleId: 'rule@v1',
	instanceId: 'rule@v1',
	message: 'test finding',
	artifacts: [],
};

const OBSERVED_2: LedgerEventInput = {
	type: FindingStatus.OBSERVED,
	timestamp: '2026-01-01T00:00:00.000Z',
	fingerprint: 'fp2',
	ruleId: 'rule@v1',
	instanceId: 'rule@v1',
	message: 'second finding',
	artifacts: [],
};

const FUTURE_EXPIRY = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
const PAST_EXPIRY = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

const BASELINED: LedgerEventInput = {
	type: FindingStatus.BASELINED,
	timestamp: '2026-01-02T00:00:00.000Z',
	fingerprint: 'fp1',
	ruleId: 'rule@v1',
	instanceId: 'rule@v1',
	message: 'test finding',
	artifacts: [],
	expiresAt: FUTURE_EXPIRY,
};

describe('Ledger', () => {
	test('stamps entryId and calls LedgerStorage.append for a valid event without entryId', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);
		await ledger.initialize();

		await ledger.append(OBSERVED);

		expect(storage.appendCalls).toBe(1);
		expect(storage.events).toHaveLength(1);
		expect(typeof storage.events[0]?.entryId).toBe('string');
		expect(storage.events[0]?.entryId.length).toBeGreaterThan(0);
		expect(typeof storage.events[0]?.runId).toBe('string');
		expect(storage.events[0]?.fingerprint).toBe('fp1');
	});

	test('throws and does not call LedgerStorage.append on invalid state transition', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);
		await ledger.initialize();

		await ledger.append(OBSERVED);
		await ledger.append(BASELINED);
		const callsBeforeInvalid = storage.appendCalls;

		await expect(ledger.append(OBSERVED)).rejects.toThrow('invalid transition');
		expect(storage.appendCalls).toBe(callsBeforeInvalid);
		expect(storage.events).toHaveLength(2);
		expect((await ledger.getFindingByFingerprint('fp1'))?.type).toBe(FindingStatus.BASELINED);
	});

	test('allows re-observing a finding after its baseline expired', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);
		await ledger.initialize();

		await ledger.append(OBSERVED);
		await ledger.append({ ...BASELINED, expiresAt: PAST_EXPIRY });
		await ledger.append(OBSERVED);

		expect((await ledger.getFindingByFingerprint('fp1'))?.type).toBe(FindingStatus.OBSERVED);
	});

	test('calls optional storage.initialize and folds pre-existing events on initialize', async () => {
		const existing: LedgerEvent = {
			...OBSERVED,
			entryId: 'entry-1',
			runId: 'run-1',
		};
		const storage = new InMemoryLedgerStorage([existing], true);
		const ledger = new Ledger(storage);

		await ledger.initialize();

		expect(storage.initializeCalls).toBe(1);
		expect(await ledger.getAllFindingsState()).toEqual([existing]);
	});

	test('guards against double initialization and uninitialized access', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);

		await expect(ledger.append(OBSERVED)).rejects.toThrow('not initialized');
		await expect(ledger.appendMany([OBSERVED])).rejects.toThrow('not initialized');
		await expect(ledger.getAllFindingsState()).rejects.toThrow('not initialized');
		await expect(ledger.getFindingByFingerprint('fp1')).rejects.toThrow('not initialized');
		await expect(ledger.getNotBaselinedFindingsState()).rejects.toThrow('not initialized');

		await ledger.initialize();
		await expect(ledger.initialize()).rejects.toThrow('already initialized');
	});

	test('appendMany validates all transitions before writing and delegates in one batch', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);
		await ledger.initialize();

		await ledger.appendMany([OBSERVED, OBSERVED_2, BASELINED]);
		expect(storage.appendManyCalls).toBe(1);
		expect(storage.events).toHaveLength(3);

		await expect(ledger.appendMany([OBSERVED_2, OBSERVED])).rejects.toThrow('invalid transition');
		expect(storage.appendManyCalls).toBe(1);
		expect(storage.events).toHaveLength(3);
	});

	test('getNotBaselinedFindingsState excludes active baselines and includes expired baselines', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);
		await ledger.initialize();

		await ledger.appendMany([
			OBSERVED,
			OBSERVED_2,
			{ ...BASELINED, fingerprint: 'fp1', expiresAt: FUTURE_EXPIRY },
			{ ...BASELINED, fingerprint: 'fp2', expiresAt: PAST_EXPIRY },
		]);

		const notBaselined = await ledger.getNotBaselinedFindingsState();
		expect(notBaselined).toHaveLength(1);
		expect(notBaselined[0]?.fingerprint).toBe('fp2');
	});
});
