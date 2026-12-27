import { describe, expect, test } from 'bun:test';
import { COLLECTOR_FACTORY_BRAND, defineCollector, isCollector } from './collector';
import { LOGGER_BRAND, type PluginContext } from './ledger';

describe('defineCollector', () => {
	test('returns function with brand symbol', () => {
		const factory = defineCollector(() => ({
			id: 'c',
			provideFacts: [],
			collect: async () => ({}),
		}));
		expect(typeof factory).toBe('function');
		expect(factory[COLLECTOR_FACTORY_BRAND]).toBe(true);
	});

	test('factory receives config and plugin context', () => {
		const warnings: string[] = [];
		const context: PluginContext = {
			rootDir: '/work/repo-b',
			logger: { [LOGGER_BRAND]: true, warn: (message) => warnings.push(message) },
		};
		const factory = defineCollector((config: { label: string }, received: PluginContext) => {
			received.logger.warn(`${received.rootDir}/${config.label}`);
			return {
				id: 'c',
				provideFacts: [],
				collect: async () => ({}),
			};
		});

		factory({ label: 'collector' }, context);

		expect(warnings).toEqual(['/work/repo-b/collector']);
	});
});

describe('isCollector', () => {
	test('true for object with correct shape', () => {
		const collector = { id: 'c', provideFacts: [], collect: async () => ({}) };
		expect(isCollector(collector)).toBe(true);
	});

	test('false if id is missing', () => {
		expect(isCollector({ provideFacts: [], collect: async () => ({}) })).toBe(false);
	});

	test('false if provideFacts is not array', () => {
		expect(isCollector({ id: 'c', provideFacts: 'bad', collect: async () => ({}) })).toBe(false);
	});

	test('false if collect is not a function', () => {
		expect(isCollector({ id: 'c', provideFacts: [] })).toBe(false);
	});
});
