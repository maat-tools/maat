import { describe, expect, test } from 'bun:test';
import {
	defineLedgerStorage,
	isLedgerStorage,
	isLedgerStorageFactory,
	LEDGER_STORAGE_FACTORY_BRAND,
	type LedgerStorage,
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
