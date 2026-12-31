import { describe, expect, test } from 'bun:test';
import {
	defineLedgerStorage,
	type FindingDetectionPayload,
	type FindingEvent,
	type FindingRevokedEvent,
	type FindingState,
	FindingStatus,
	isLedgerStorage,
	isLedgerStorageFactory,
	LEDGER_STORAGE_FACTORY_BRAND,
	type LedgerEntryBase,
	type LedgerEventInput,
	type LedgerStorage,
	LOGGER_BRAND,
	type PluginContext,
} from './ledger';

function createValidStorage(): LedgerStorage {
	return {
		readAll: async () => [],
		append: async () => {},
		appendMany: async () => {},
	};
}

describe('defineLedgerStorage', () => {
	test('returns function with brand symbol', () => {
		const factory = defineLedgerStorage(() => createValidStorage());
		expect(typeof factory).toBe('function');
		expect(factory[LEDGER_STORAGE_FACTORY_BRAND]).toBe(true);
		expect(isLedgerStorageFactory(factory)).toBe(true);
	});

	test('isLedgerStorageFactory returns false for unbranded function or non-function', () => {
		expect(isLedgerStorageFactory(() => createValidStorage())).toBe(false);
		expect(isLedgerStorageFactory({})).toBe(false);
		expect(isLedgerStorageFactory(null)).toBe(false);
	});
});

describe('PluginContext', () => {
	test('defineLedgerStorage factory receives config and plugin context', () => {
		const warnings: string[] = [];
		const context: PluginContext = {
			rootDir: '/work/repo-b',
			logger: { [LOGGER_BRAND]: true, warn: (message) => warnings.push(message) },
		};
		const factory = defineLedgerStorage((config: { path: string }, received: PluginContext) => {
			received.logger.warn(`${received.rootDir}/${config.path}`);
			return createValidStorage();
		});

		factory({ path: 'ledger.ndjson' }, context);

		expect(warnings).toEqual(['/work/repo-b/ledger.ndjson']);
	});
});

describe('isLedgerStorage', () => {
	test('true for object with readAll, append, appendMany', () => {
		expect(isLedgerStorage(createValidStorage())).toBe(true);
	});

	test('true when optional initialize is a function', () => {
		expect(isLedgerStorage({ ...createValidStorage(), initialize: async () => {} })).toBe(true);
	});

	test('false when initialize is present but not a function', () => {
		expect(isLedgerStorage({ ...createValidStorage(), initialize: 'bad' })).toBe(false);
	});

	test('false when required methods are missing', () => {
		expect(isLedgerStorage(null)).toBe(false);
		expect(isLedgerStorage({ append: async () => {}, appendMany: async () => {} })).toBe(false);
		expect(isLedgerStorage({ readAll: async () => [], appendMany: async () => {} })).toBe(false);
		expect(isLedgerStorage({ readAll: async () => [], append: async () => {} })).toBe(false);
	});
});

describe('lean ledger event contracts', () => {
	test('supports detection events, lean transition events, and materialized FindingState', () => {
		const base: LedgerEntryBase = {
			entryId: 'entry-1',
			runId: 'run-1',
			timestamp: '2026-01-01T00:00:00.000Z',
			fingerprint: 'fp1',
		};
		const detection: FindingDetectionPayload = {
			ruleId: 'rule@v1',
			instanceId: 'rule@v1',
			message: 'candidate finding',
			artifacts: [],
			requiresVerification: true,
			codeHash: 'hash-1',
		};
		const candidateEvent: FindingEvent = {
			...base,
			...detection,
			type: FindingStatus.CANDIDATE,
			requiresVerification: true,
		};
		const baselinedInput: LedgerEventInput = {
			timestamp: '2026-01-02T00:00:00.000Z',
			fingerprint: 'fp1',
			type: FindingStatus.BASELINED,
			expiresAt: '2026-02-01T00:00:00.000Z',
			reason: 'accepted temporarily',
		};
		const revokedEvent: FindingRevokedEvent = {
			...base,
			type: FindingStatus.REVOKED,
			reason: 'false positive',
		};
		const state: FindingState = {
			...base,
			...detection,
			requiresVerification: true,
			codeHash: 'hash-1',
			type: FindingStatus.BASELINED,
			expiresAt: '2026-02-01T00:00:00.000Z',
			reason: 'accepted temporarily',
		};

		expect(candidateEvent.type).toBe(FindingStatus.CANDIDATE);
		expect(baselinedInput.type).toBe(FindingStatus.BASELINED);
		expect(revokedEvent.reason).toBe('false positive');
		expect(state.requiresVerification).toBe(true);
		expect(state.codeHash).toBe('hash-1');
	});
});
