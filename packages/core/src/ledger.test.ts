import { describe, expect, test } from 'bun:test';
import {
	type FindingDetectionPayload,
	type FindingState,
	FindingStatus,
	type LedgerEntryBase,
	type LedgerEvent,
	type LedgerEventInput,
	type LedgerStorage,
} from '@maat-tools/contracts';
import { Ledger } from './index';

class InMemoryLedgerStorage implements LedgerStorage {
	public readonly events: LedgerEvent[] = [];
	public appendCalls = 0;
	public appendManyCalls = 0;
	public initializeCalls = 0;
	public readAllCalls = 0;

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
		this.readAllCalls += 1;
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

const OBSERVED: Omit<LedgerEntryBase, 'entryId' | 'runId'> &
	FindingDetectionPayload & {
		readonly type: typeof FindingStatus.OBSERVED;
		readonly requiresVerification: false;
	} = {
	type: FindingStatus.OBSERVED,
	timestamp: '2026-01-01T00:00:00.000Z',
	fingerprint: 'fp1',
	ruleId: 'rule@v1',
	instanceId: 'rule@v1',
	message: 'test finding',
	artifacts: [],
	requiresVerification: false,
};

const OBSERVED_2: LedgerEventInput = {
	type: FindingStatus.OBSERVED,
	timestamp: '2026-01-01T00:00:00.000Z',
	fingerprint: 'fp2',
	ruleId: 'rule@v1',
	instanceId: 'rule@v1',
	message: 'second finding',
	artifacts: [],
	requiresVerification: false,
};

const FUTURE_EXPIRY = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
const PAST_EXPIRY = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

const BASELINED: LedgerEventInput = {
	type: FindingStatus.BASELINED,
	timestamp: '2026-01-02T00:00:00.000Z',
	fingerprint: 'fp1',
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
		await ledger.append({ ...OBSERVED, timestamp: new Date().toISOString() });

		expect((await ledger.getFindingByFingerprint('fp1'))?.type).toBe(FindingStatus.OBSERVED);
	});

	test('calls optional storage.initialize and folds pre-existing events on initialize', async () => {
		const existing: LedgerEvent & FindingState = {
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
		await expect(ledger.getAllEvents()).rejects.toThrow('not initialized');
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

	test('folds lean baselined transition onto prior candidate detection event into FindingState', async () => {
		const candidateEvent: LedgerEvent = {
			entryId: 'entry-1',
			runId: 'run-1',
			type: FindingStatus.CANDIDATE,
			timestamp: '2026-01-01T00:00:00.000Z',
			fingerprint: 'fp-candidate',
			ruleId: 'rule@v1',
			instanceId: 'rule@v1#1',
			message: 'candidate finding',
			artifacts: [{ kind: 'file', data: { path: 'src/a.ts' } }],
			requiresVerification: true,
			codeHash: 'hash-123',
		};
		const confirmEvent: LedgerEvent = {
			entryId: 'entry-confirm',
			runId: 'run-1',
			type: FindingStatus.OBSERVED,
			timestamp: '2026-01-01T12:00:00.000Z',
			fingerprint: 'fp-candidate',
		};
		const leanBaselinedEvent: LedgerEvent = {
			entryId: 'entry-2',
			runId: 'run-2',
			type: FindingStatus.BASELINED,
			timestamp: '2026-01-02T00:00:00.000Z',
			fingerprint: 'fp-candidate',
			expiresAt: FUTURE_EXPIRY,
			reason: 'accepted for 30 days',
		};
		const storage = new InMemoryLedgerStorage([candidateEvent, confirmEvent, leanBaselinedEvent]);
		const ledger = new Ledger(storage);
		await ledger.initialize();

		const state = await ledger.getFindingByFingerprint('fp-candidate');
		expect(state).toEqual({
			entryId: 'entry-2',
			runId: 'run-2',
			timestamp: '2026-01-02T00:00:00.000Z',
			fingerprint: 'fp-candidate',
			type: FindingStatus.BASELINED,
			ruleId: 'rule@v1',
			instanceId: 'rule@v1#1',
			message: 'candidate finding',
			artifacts: [{ kind: 'file', data: { path: 'src/a.ts' } }],
			requiresVerification: true,
			codeHash: 'hash-123',
			expiresAt: FUTURE_EXPIRY,
			reason: 'accepted for 30 days',
		});
	});

	test('folds lean verify, revoke, reopen, and resolve transitions while preserving detection payload', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);
		await ledger.initialize();

		await ledger.append({
			type: FindingStatus.CANDIDATE,
			timestamp: '2026-01-01T00:00:00.000Z',
			fingerprint: 'fp-flow',
			ruleId: 'rule@v1',
			instanceId: 'rule@v1',
			message: 'candidate flow',
			artifacts: [],
			requiresVerification: true,
			codeHash: 'hash-flow',
		});

		await ledger.append({
			type: FindingStatus.REVOKED,
			timestamp: '2026-01-02T00:00:00.000Z',
			fingerprint: 'fp-flow',
			reason: 'false positive',
		});
		expect(await ledger.getFindingByFingerprint('fp-flow')).toMatchObject({
			type: FindingStatus.REVOKED,
			ruleId: 'rule@v1',
			message: 'candidate flow',
			requiresVerification: true,
			codeHash: 'hash-flow',
			reason: 'false positive',
		});

		await ledger.append({
			type: FindingStatus.CANDIDATE,
			timestamp: '2026-01-03T00:00:00.000Z',
			fingerprint: 'fp-flow',
		});
		expect(await ledger.getFindingByFingerprint('fp-flow')).toMatchObject({
			type: FindingStatus.CANDIDATE,
			ruleId: 'rule@v1',
			requiresVerification: true,
			codeHash: 'hash-flow',
		});

		await ledger.append({
			type: FindingStatus.OBSERVED,
			timestamp: '2026-01-04T00:00:00.000Z',
			fingerprint: 'fp-flow',
			reason: 'confirmed',
		});
		expect(await ledger.getFindingByFingerprint('fp-flow')).toMatchObject({
			type: FindingStatus.OBSERVED,
			ruleId: 'rule@v1',
			requiresVerification: true,
			codeHash: 'hash-flow',
			reason: 'confirmed',
		});

		await ledger.append({
			type: FindingStatus.RESOLVED,
			timestamp: '2026-01-05T00:00:00.000Z',
			fingerprint: 'fp-flow',
		});
		const resolved = await ledger.getFindingByFingerprint('fp-flow');
		expect(resolved?.type).toBe(FindingStatus.RESOLVED);
		expect(resolved?.ruleId).toBe('rule@v1');
		expect(resolved?.reason).toBeUndefined();
	});

	test('throws when a lean transition event has no prior detection event on append or initialize', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);
		await ledger.initialize();

		await expect(ledger.append(BASELINED)).rejects.toThrow('without a prior detection event');
		expect(storage.appendCalls).toBe(0);

		const orphanEvent: LedgerEvent = {
			entryId: 'entry-orphan',
			runId: 'run-orphan',
			type: FindingStatus.RESOLVED,
			timestamp: '2026-01-02T00:00:00.000Z',
			fingerprint: 'fp-missing',
		};
		const brokenLedger = new Ledger(new InMemoryLedgerStorage([orphanEvent]));
		await expect(brokenLedger.initialize()).rejects.toThrow('without a prior detection event');
	});

	test('appendMany leaves the ledger untouched when storage.appendMany rejects', async () => {
		const storage = new InMemoryLedgerStorage();
		storage.appendMany = async () => {
			storage.appendManyCalls += 1;
			throw new Error('disk full');
		};
		const ledger = new Ledger(storage);
		await ledger.initialize();

		await expect(ledger.appendMany([OBSERVED, OBSERVED_2])).rejects.toThrow('disk full');

		expect(storage.appendManyCalls).toBe(1);
		expect(await ledger.getFindingByFingerprint('fp1')).toBeNull();
		expect(await ledger.getFindingByFingerprint('fp2')).toBeNull();
		expect(await ledger.getAllFindingsState()).toEqual([]);
	});

	test('appendMany rejects intra-batch transitions on the same fingerprint without touching storage or state', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);
		await ledger.initialize();

		await expect(ledger.appendMany([OBSERVED, BASELINED, OBSERVED])).rejects.toThrow('invalid transition');

		expect(storage.appendManyCalls).toBe(0);
		expect(await ledger.getFindingByFingerprint('fp1')).toBeNull();
	});

	test('initialize reports an actionable error for an orphan transition and leaves no partial state on retry', async () => {
		const detection: LedgerEvent = { ...OBSERVED, entryId: 'entry-1', runId: 'run-1' };
		const orphan: LedgerEvent = {
			entryId: 'entry-2',
			runId: 'run-1',
			type: FindingStatus.RESOLVED,
			timestamp: '2026-01-02T00:00:00.000Z',
			fingerprint: 'fp99',
		};
		const storage = new InMemoryLedgerStorage([detection, orphan]);
		const ledger = new Ledger(storage);

		await expect(ledger.initialize()).rejects.toThrow(
			`invalid transition: cannot apply "${FindingStatus.RESOLVED}" to "fp99" without a prior detection event. ` +
				'Check the ledger file for manual edits or a broken Git merge affecting "fp99", ' +
				'and restore the missing detection event from Git history or remove the orphan line.',
		);

		storage.events.length = 0;
		await ledger.initialize();

		expect(await ledger.getAllFindingsState()).toEqual([]);
	});

	test('initialize folds 5,000 distinct fingerprints and applies later transitions', async () => {
		const distinctFindings = 5000;
		const resolvedFindings = 1000;
		const detections: LedgerEvent[] = Array.from({ length: distinctFindings }, (_, index) => ({
			...OBSERVED,
			entryId: `entry-${index}`,
			runId: 'run-1',
			fingerprint: `fp-${index}`,
		}));
		const transitions: LedgerEvent[] = Array.from({ length: resolvedFindings }, (_, index) => ({
			entryId: `entry-resolved-${index}`,
			runId: 'run-2',
			type: FindingStatus.RESOLVED,
			timestamp: '2026-01-02T00:00:00.000Z',
			fingerprint: `fp-${index}`,
		}));
		const ledger = new Ledger(new InMemoryLedgerStorage([...detections, ...transitions]));

		await ledger.initialize();

		const states = await ledger.getAllFindingsState();
		const resolved = states.filter((state) => state.type === FindingStatus.RESOLVED);
		const observed = states.filter((state) => state.type === FindingStatus.OBSERVED);
		expect(states).toHaveLength(distinctFindings);
		expect(resolved).toHaveLength(resolvedFindings);
		expect(observed).toHaveLength(distinctFindings - resolvedFindings);
		expect((await ledger.getFindingByFingerprint('fp-999'))?.type).toBe(FindingStatus.RESOLVED);
		expect((await ledger.getFindingByFingerprint('fp-1000'))?.type).toBe(FindingStatus.OBSERVED);
	});

	test('append and appendMany report the same actionable orphan-transition error as initialize', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);
		await ledger.initialize();
		const expected =
			`invalid transition: cannot apply "${FindingStatus.BASELINED}" to "fp1" without a prior detection event. ` +
			'Check the ledger file for manual edits or a broken Git merge affecting "fp1", ' +
			'and restore the missing detection event from Git history or remove the orphan line.';

		await expect(ledger.append(BASELINED)).rejects.toThrow(expected);
		await expect(ledger.appendMany([BASELINED])).rejects.toThrow(expected);

		expect(storage.appendCalls).toBe(0);
		expect(storage.appendManyCalls).toBe(0);
	});

	test('getAllEvents reads all raw events on demand from storage', async () => {
		const storage = new InMemoryLedgerStorage();
		const ledger = new Ledger(storage);
		await ledger.initialize();
		expect(storage.readAllCalls).toBe(1);

		await ledger.append(OBSERVED);
		await ledger.append(BASELINED);

		const events = await ledger.getAllEvents();
		expect(storage.readAllCalls).toBe(2);
		expect(events).toHaveLength(2);
		expect(events.map((event) => event.type)).toEqual([FindingStatus.OBSERVED, FindingStatus.BASELINED]);
	});
});

const PROB_CANDIDATE_1: LedgerEventInput = {
	type: FindingStatus.CANDIDATE,
	timestamp: '2026-01-01T00:00:00.000Z',
	fingerprint: 'fp-1',
	ruleId: 'rule@v1',
	instanceId: 'rule@v1',
	message: 'probabilistic finding v1',
	artifacts: [],
	requiresVerification: true,
	codeHash: 'hash-1',
};

const PROB_CANDIDATE_2: LedgerEventInput = {
	...PROB_CANDIDATE_1,
	timestamp: '2026-01-10T00:00:00.000Z',
	message: 'probabilistic finding v2',
	codeHash: 'hash-2',
};

const DET_OBSERVED_1: LedgerEventInput = {
	type: FindingStatus.OBSERVED,
	timestamp: '2026-01-01T00:00:00.000Z',
	fingerprint: 'fp-1',
	ruleId: 'rule@v1',
	instanceId: 'rule@v1',
	message: 'deterministic finding',
	artifacts: [],
	requiresVerification: false,
};

async function seedLedger(events: LedgerEventInput[]): Promise<{ ledger: Ledger; storage: InMemoryLedgerStorage }> {
	const storage = new InMemoryLedgerStorage();
	const ledger = new Ledger(storage);
	await ledger.initialize();
	for (const event of events) {
		await ledger.append(event);
	}
	storage.appendCalls = 0;
	storage.appendManyCalls = 0;
	return { ledger, storage };
}

describe('Ledger v1.0 state machine', () => {
	test('initialize validates pre-expiry BASELINED -> OBSERVED using input.timestamp and leaves ledger uninitialized', async () => {
		const events: LedgerEvent[] = [
			{
				entryId: 'e1',
				runId: 'r1',
				type: FindingStatus.OBSERVED,
				timestamp: '2026-01-01T00:00:00.000Z',
				fingerprint: 'fp-1',
				ruleId: 'rule@v1',
				instanceId: 'rule@v1',
				message: 'det',
				artifacts: [],
				requiresVerification: false,
			},
			{
				entryId: 'e2',
				runId: 'r1',
				type: FindingStatus.BASELINED,
				timestamp: '2026-01-02T00:00:00.000Z',
				fingerprint: 'fp-1',
				expiresAt: '2026-01-10T00:00:00.000Z',
			},
			{
				entryId: 'e3',
				runId: 'r1',
				type: FindingStatus.OBSERVED,
				timestamp: '2026-01-05T00:00:00.000Z',
				fingerprint: 'fp-1',
				ruleId: 'rule@v1',
				instanceId: 'rule@v1',
				message: 'det',
				artifacts: [],
				requiresVerification: false,
			},
		];
		const ledger = new Ledger(new InMemoryLedgerStorage(events));

		await expect(ledger.initialize()).rejects.toThrow('invalid transition');
		await expect(ledger.getAllFindingsState()).rejects.toThrow('not initialized');
	});

	test('rejects all forbidden transitions across all states without calling storage or mutating cache', async () => {
		const cases: { label: string; seed: LedgerEventInput[]; forbidden: LedgerEventInput }[] = [
			{
				label: 'undefined -> lean OBSERVED',
				seed: [],
				forbidden: { type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'undefined -> lean CANDIDATE',
				seed: [],
				forbidden: { type: FindingStatus.CANDIDATE, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'CANDIDATE -> RESOLVED',
				seed: [PROB_CANDIDATE_1],
				forbidden: { type: FindingStatus.RESOLVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'CANDIDATE -> BASELINED',
				seed: [PROB_CANDIDATE_1],
				forbidden: {
					type: FindingStatus.BASELINED,
					timestamp: '2026-01-02T00:00:00.000Z',
					fingerprint: 'fp-1',
					expiresAt: '2026-02-01T00:00:00.000Z',
				},
			},
			{
				label: 'CANDIDATE -> same codeHash CANDIDATE',
				seed: [PROB_CANDIDATE_1],
				forbidden: { ...PROB_CANDIDATE_1, timestamp: '2026-01-02T00:00:00.000Z' },
			},
			{
				label: 'CANDIDATE -> lean CANDIDATE',
				seed: [PROB_CANDIDATE_1],
				forbidden: { type: FindingStatus.CANDIDATE, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'CANDIDATE -> detection OBSERVED',
				seed: [PROB_CANDIDATE_1],
				forbidden: { ...DET_OBSERVED_1, timestamp: '2026-01-02T00:00:00.000Z' },
			},
			{
				label: 'OBSERVED -> OBSERVED',
				seed: [DET_OBSERVED_1],
				forbidden: { ...DET_OBSERVED_1, timestamp: '2026-01-02T00:00:00.000Z' },
			},
			{
				label: 'OBSERVED -> lean OBSERVED',
				seed: [DET_OBSERVED_1],
				forbidden: { type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'OBSERVED (det) -> CANDIDATE',
				seed: [DET_OBSERVED_1],
				forbidden: { ...PROB_CANDIDATE_2, timestamp: '2026-01-02T00:00:00.000Z' },
			},
			{
				label: 'OBSERVED (prob) -> same codeHash CANDIDATE',
				seed: [
					PROB_CANDIDATE_1,
					{ type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
				],
				forbidden: { ...PROB_CANDIDATE_1, timestamp: '2026-01-03T00:00:00.000Z' },
			},
			{
				label: 'OBSERVED (prob) -> lean CANDIDATE',
				seed: [
					PROB_CANDIDATE_1,
					{ type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
				],
				forbidden: { type: FindingStatus.CANDIDATE, timestamp: '2026-01-03T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'active BASELINED -> OBSERVED',
				seed: [
					DET_OBSERVED_1,
					{
						type: FindingStatus.BASELINED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						expiresAt: '2026-02-01T00:00:00.000Z',
					},
				],
				forbidden: { ...DET_OBSERVED_1, timestamp: '2026-01-15T00:00:00.000Z' },
			},
			{
				label: 'active BASELINED -> BASELINED',
				seed: [
					DET_OBSERVED_1,
					{
						type: FindingStatus.BASELINED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						expiresAt: '2026-02-01T00:00:00.000Z',
					},
				],
				forbidden: {
					type: FindingStatus.BASELINED,
					timestamp: '2026-01-15T00:00:00.000Z',
					fingerprint: 'fp-1',
					expiresAt: '2026-03-01T00:00:00.000Z',
				},
			},
			{
				label: 'active BASELINED (det) -> CANDIDATE',
				seed: [
					DET_OBSERVED_1,
					{
						type: FindingStatus.BASELINED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						expiresAt: '2026-02-01T00:00:00.000Z',
					},
				],
				forbidden: { ...PROB_CANDIDATE_2, timestamp: '2026-01-15T00:00:00.000Z' },
			},
			{
				label: 'active BASELINED (prob) -> same codeHash CANDIDATE',
				seed: [
					PROB_CANDIDATE_1,
					{ type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
					{
						type: FindingStatus.BASELINED,
						timestamp: '2026-01-03T00:00:00.000Z',
						fingerprint: 'fp-1',
						expiresAt: '2026-02-01T00:00:00.000Z',
					},
				],
				forbidden: { ...PROB_CANDIDATE_1, timestamp: '2026-01-15T00:00:00.000Z' },
			},
			{
				label: 'expired BASELINED (det) -> CANDIDATE',
				seed: [
					DET_OBSERVED_1,
					{
						type: FindingStatus.BASELINED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						expiresAt: '2026-01-10T00:00:00.000Z',
					},
				],
				forbidden: { ...PROB_CANDIDATE_2, timestamp: '2026-01-15T00:00:00.000Z' },
			},
			{
				label: 'expired BASELINED (prob) -> same codeHash CANDIDATE',
				seed: [
					PROB_CANDIDATE_1,
					{ type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
					{
						type: FindingStatus.BASELINED,
						timestamp: '2026-01-03T00:00:00.000Z',
						fingerprint: 'fp-1',
						expiresAt: '2026-01-10T00:00:00.000Z',
					},
				],
				forbidden: { ...PROB_CANDIDATE_1, timestamp: '2026-01-15T00:00:00.000Z' },
			},
			{
				label: 'RESOLVED -> BASELINED',
				seed: [
					DET_OBSERVED_1,
					{ type: FindingStatus.RESOLVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
				],
				forbidden: {
					type: FindingStatus.BASELINED,
					timestamp: '2026-01-03T00:00:00.000Z',
					fingerprint: 'fp-1',
					expiresAt: '2026-02-01T00:00:00.000Z',
				},
			},
			{
				label: 'RESOLVED -> REVOKED',
				seed: [
					DET_OBSERVED_1,
					{ type: FindingStatus.RESOLVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
				],
				forbidden: {
					type: FindingStatus.REVOKED,
					timestamp: '2026-01-03T00:00:00.000Z',
					fingerprint: 'fp-1',
					reason: 'no',
				},
			},
			{
				label: 'RESOLVED -> RESOLVED',
				seed: [
					DET_OBSERVED_1,
					{ type: FindingStatus.RESOLVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
				],
				forbidden: { type: FindingStatus.RESOLVED, timestamp: '2026-01-03T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'RESOLVED (det) -> lean OBSERVED',
				seed: [
					DET_OBSERVED_1,
					{ type: FindingStatus.RESOLVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
				],
				forbidden: { type: FindingStatus.OBSERVED, timestamp: '2026-01-03T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'RESOLVED (det) -> detection CANDIDATE',
				seed: [
					DET_OBSERVED_1,
					{ type: FindingStatus.RESOLVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
				],
				forbidden: { ...PROB_CANDIDATE_1, timestamp: '2026-01-03T00:00:00.000Z' },
			},
			{
				label: 'RESOLVED (prob) -> lean CANDIDATE',
				seed: [
					PROB_CANDIDATE_1,
					{ type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
					{ type: FindingStatus.RESOLVED, timestamp: '2026-01-03T00:00:00.000Z', fingerprint: 'fp-1' },
				],
				forbidden: { type: FindingStatus.CANDIDATE, timestamp: '2026-01-04T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'RESOLVED (prob) -> detection OBSERVED',
				seed: [
					PROB_CANDIDATE_1,
					{ type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
					{ type: FindingStatus.RESOLVED, timestamp: '2026-01-03T00:00:00.000Z', fingerprint: 'fp-1' },
				],
				forbidden: { ...DET_OBSERVED_1, timestamp: '2026-01-04T00:00:00.000Z' },
			},
			{
				label: 'REVOKED -> BASELINED',
				seed: [
					DET_OBSERVED_1,
					{
						type: FindingStatus.REVOKED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						reason: 'false positive',
					},
				],
				forbidden: {
					type: FindingStatus.BASELINED,
					timestamp: '2026-01-03T00:00:00.000Z',
					fingerprint: 'fp-1',
					expiresAt: '2026-02-01T00:00:00.000Z',
				},
			},
			{
				label: 'REVOKED -> RESOLVED',
				seed: [
					DET_OBSERVED_1,
					{
						type: FindingStatus.REVOKED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						reason: 'false positive',
					},
				],
				forbidden: { type: FindingStatus.RESOLVED, timestamp: '2026-01-03T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'REVOKED -> REVOKED',
				seed: [
					DET_OBSERVED_1,
					{
						type: FindingStatus.REVOKED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						reason: 'false positive',
					},
				],
				forbidden: {
					type: FindingStatus.REVOKED,
					timestamp: '2026-01-03T00:00:00.000Z',
					fingerprint: 'fp-1',
					reason: 'again',
				},
			},
			{
				label: 'REVOKED (det) -> detection OBSERVED',
				seed: [
					DET_OBSERVED_1,
					{
						type: FindingStatus.REVOKED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						reason: 'false positive',
					},
				],
				forbidden: { ...DET_OBSERVED_1, timestamp: '2026-01-03T00:00:00.000Z' },
			},
			{
				label: 'REVOKED (det) -> lean CANDIDATE',
				seed: [
					DET_OBSERVED_1,
					{
						type: FindingStatus.REVOKED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						reason: 'false positive',
					},
				],
				forbidden: { type: FindingStatus.CANDIDATE, timestamp: '2026-01-03T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'REVOKED (det) -> detection CANDIDATE',
				seed: [
					DET_OBSERVED_1,
					{
						type: FindingStatus.REVOKED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						reason: 'false positive',
					},
				],
				forbidden: { ...PROB_CANDIDATE_2, timestamp: '2026-01-03T00:00:00.000Z' },
			},
			{
				label: 'REVOKED (prob) -> lean OBSERVED',
				seed: [
					PROB_CANDIDATE_1,
					{
						type: FindingStatus.REVOKED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						reason: 'false positive',
					},
				],
				forbidden: { type: FindingStatus.OBSERVED, timestamp: '2026-01-03T00:00:00.000Z', fingerprint: 'fp-1' },
			},
			{
				label: 'REVOKED (prob) -> same codeHash CANDIDATE',
				seed: [
					PROB_CANDIDATE_1,
					{
						type: FindingStatus.REVOKED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						reason: 'false positive',
					},
				],
				forbidden: { ...PROB_CANDIDATE_1, timestamp: '2026-01-03T00:00:00.000Z' },
			},
		];

		for (const { label, seed, forbidden } of cases) {
			const { ledger, storage } = await seedLedger(seed);
			const stateBefore = await ledger.getFindingByFingerprint('fp-1');

			await expect(ledger.append(forbidden), label).rejects.toThrow('invalid transition');
			await expect(ledger.appendMany([forbidden]), label).rejects.toThrow('invalid transition');
			expect(storage.appendCalls, label).toBe(0);
			expect(storage.appendManyCalls, label).toBe(0);
			expect(await ledger.getFindingByFingerprint('fp-1'), label).toEqual(stateBefore);
		}
	});

	test('allows CANDIDATE detection with changed codeHash from CANDIDATE, OBSERVED, active/expired BASELINED, and REVOKED', async () => {
		const validSeeds: { label: string; seed: LedgerEventInput[] }[] = [
			{ label: 'CANDIDATE', seed: [PROB_CANDIDATE_1] },
			{
				label: 'OBSERVED',
				seed: [
					PROB_CANDIDATE_1,
					{ type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
				],
			},
			{
				label: 'active BASELINED',
				seed: [
					PROB_CANDIDATE_1,
					{ type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
					{
						type: FindingStatus.BASELINED,
						timestamp: '2026-01-03T00:00:00.000Z',
						fingerprint: 'fp-1',
						expiresAt: '2026-02-01T00:00:00.000Z',
					},
				],
			},
			{
				label: 'expired BASELINED',
				seed: [
					PROB_CANDIDATE_1,
					{ type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
					{
						type: FindingStatus.BASELINED,
						timestamp: '2026-01-03T00:00:00.000Z',
						fingerprint: 'fp-1',
						expiresAt: '2026-01-05T00:00:00.000Z',
					},
				],
			},
			{
				label: 'REVOKED',
				seed: [
					PROB_CANDIDATE_1,
					{
						type: FindingStatus.REVOKED,
						timestamp: '2026-01-02T00:00:00.000Z',
						fingerprint: 'fp-1',
						reason: 'false positive',
					},
				],
			},
		];

		for (const { label, seed } of validSeeds) {
			const { ledger } = await seedLedger(seed);
			await ledger.append(PROB_CANDIDATE_2);
			const state = await ledger.getFindingByFingerprint('fp-1');
			expect(state?.type, label).toBe(FindingStatus.CANDIDATE);
			expect(state?.codeHash, label).toBe('hash-2');
			expect(state?.message, label).toBe('probabilistic finding v2');
			expect(state?.expiresAt, label).toBeUndefined();
		}
	});

	test('allows valid lifecycle transitions for expired BASELINED, RESOLVED, and REVOKED', async () => {
		const expiredSeed: LedgerEventInput[] = [
			DET_OBSERVED_1,
			{
				type: FindingStatus.BASELINED,
				timestamp: '2026-01-02T00:00:00.000Z',
				fingerprint: 'fp-1',
				expiresAt: '2026-01-10T00:00:00.000Z',
			},
		];
		const { ledger: reObserved } = await seedLedger(expiredSeed);
		await reObserved.append({ ...DET_OBSERVED_1, timestamp: '2026-01-10T00:00:00.000Z' });
		expect((await reObserved.getFindingByFingerprint('fp-1'))?.type).toBe(FindingStatus.OBSERVED);

		const { ledger: reBaselined } = await seedLedger(expiredSeed);
		await reBaselined.append({
			type: FindingStatus.BASELINED,
			timestamp: '2026-01-15T00:00:00.000Z',
			fingerprint: 'fp-1',
			expiresAt: '2026-02-15T00:00:00.000Z',
		});
		expect((await reBaselined.getFindingByFingerprint('fp-1'))?.expiresAt).toBe('2026-02-15T00:00:00.000Z');

		const { ledger: resolvedDet } = await seedLedger([
			DET_OBSERVED_1,
			{ type: FindingStatus.RESOLVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
		]);
		await resolvedDet.append({ ...DET_OBSERVED_1, timestamp: '2026-01-05T00:00:00.000Z' });
		expect((await resolvedDet.getFindingByFingerprint('fp-1'))?.type).toBe(FindingStatus.OBSERVED);

		const { ledger: resolvedProb } = await seedLedger([
			PROB_CANDIDATE_1,
			{ type: FindingStatus.OBSERVED, timestamp: '2026-01-02T00:00:00.000Z', fingerprint: 'fp-1' },
			{ type: FindingStatus.RESOLVED, timestamp: '2026-01-03T00:00:00.000Z', fingerprint: 'fp-1' },
		]);
		await resolvedProb.append({ ...PROB_CANDIDATE_1, timestamp: '2026-01-05T00:00:00.000Z' });
		expect((await resolvedProb.getFindingByFingerprint('fp-1'))?.type).toBe(FindingStatus.CANDIDATE);

		const { ledger: reopenedDet } = await seedLedger([
			DET_OBSERVED_1,
			{
				type: FindingStatus.REVOKED,
				timestamp: '2026-01-02T00:00:00.000Z',
				fingerprint: 'fp-1',
				reason: 'false positive',
			},
		]);
		await reopenedDet.append({
			type: FindingStatus.OBSERVED,
			timestamp: '2026-01-05T00:00:00.000Z',
			fingerprint: 'fp-1',
		});
		expect((await reopenedDet.getFindingByFingerprint('fp-1'))?.type).toBe(FindingStatus.OBSERVED);
	});

	test('rejects invalid field invariants on append and initialize without writing to storage', async () => {
		const invalidInputs: { label: string; seed: LedgerEventInput[]; input: LedgerEventInput }[] = [
			{
				label: 'invalid timestamp',
				seed: [],
				input: { ...DET_OBSERVED_1, timestamp: 'not-a-date' },
			},
			{
				label: 'OBSERVED detection with requiresVerification true',
				seed: [],
				input: {
					...DET_OBSERVED_1,
					requiresVerification: true,
				} as unknown as LedgerEventInput,
			},
			{
				label: 'CANDIDATE detection with blank codeHash',
				seed: [],
				input: { ...PROB_CANDIDATE_1, codeHash: '   ' },
			},
			{
				label: 'CANDIDATE detection with missing codeHash',
				seed: [],
				input: {
					...PROB_CANDIDATE_1,
					codeHash: undefined,
				} as unknown as LedgerEventInput,
			},
			{
				label: 'REVOKED with whitespace-only reason',
				seed: [DET_OBSERVED_1],
				input: {
					type: FindingStatus.REVOKED,
					timestamp: '2026-01-02T00:00:00.000Z',
					fingerprint: 'fp-1',
					reason: '   ',
				},
			},
			{
				label: 'BASELINED with invalid expiresAt',
				seed: [DET_OBSERVED_1],
				input: {
					type: FindingStatus.BASELINED,
					timestamp: '2026-01-02T00:00:00.000Z',
					fingerprint: 'fp-1',
					expiresAt: 'invalid-date',
				},
			},
			{
				label: 'BASELINED with expiresAt equal to timestamp',
				seed: [DET_OBSERVED_1],
				input: {
					type: FindingStatus.BASELINED,
					timestamp: '2026-01-02T00:00:00.000Z',
					fingerprint: 'fp-1',
					expiresAt: '2026-01-02T00:00:00.000Z',
				},
			},
			{
				label: 'BASELINED with expiresAt before timestamp',
				seed: [DET_OBSERVED_1],
				input: {
					type: FindingStatus.BASELINED,
					timestamp: '2026-01-02T00:00:00.000Z',
					fingerprint: 'fp-1',
					expiresAt: '2026-01-01T00:00:00.000Z',
				},
			},
		];

		for (const { label, seed, input } of invalidInputs) {
			const { ledger, storage } = await seedLedger(seed);
			await expect(ledger.append(input), label).rejects.toThrow('invalid transition');
			expect(storage.appendCalls, label).toBe(0);

			const preloadedEvents: LedgerEvent[] = [
				...seed.map((event, index) => ({ ...event, entryId: `seed-${index}`, runId: 'r1' })),
				{ ...input, entryId: 'bad', runId: 'r2' },
			];
			const brokenLedger = new Ledger(new InMemoryLedgerStorage(preloadedEvents));
			await expect(brokenLedger.initialize(), `${label} (initialize)`).rejects.toThrow('invalid transition');
		}
	});
});
