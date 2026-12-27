import { describe, expect, test } from 'bun:test';
import { CLASSIFIER_FACTORY_BRAND, defineClassifier, isClassifier, isClassifierFactory } from './classifier';
import { LOGGER_BRAND, type PluginContext } from './ledger';

describe('defineClassifier', () => {
	test('returns function with brand symbol', () => {
		const factory = defineClassifier(() => ({
			id: 'c',
			needFacts: [],
			provideFacts: [],
			classify: async () => ({ facts: {} }),
		}));
		expect(typeof factory).toBe('function');
		expect(factory[CLASSIFIER_FACTORY_BRAND]).toBe(true);
	});

	test('factory receives config and plugin context', () => {
		const warnings: string[] = [];
		const context: PluginContext = {
			rootDir: '/work/repo-b',
			logger: { [LOGGER_BRAND]: true, warn: (message) => warnings.push(message) },
		};
		const factory = defineClassifier((config: { label: string }, received: PluginContext) => {
			received.logger.warn(`${received.rootDir}/${config.label}`);
			return {
				id: 'c',
				needFacts: [],
				provideFacts: [],
				classify: async () => ({ facts: {} }),
			};
		});

		factory({ label: 'classifier' }, context);

		expect(warnings).toEqual(['/work/repo-b/classifier']);
	});
});

describe('isClassifierFactory', () => {
	test('true for branded function', () => {
		const factory = defineClassifier(() => ({
			id: 'c',
			needFacts: [],
			provideFacts: [],
			classify: async () => ({ facts: {} }),
		}));
		expect(isClassifierFactory(factory)).toBe(true);
	});

	test('false for plain function', () => {
		expect(isClassifierFactory(() => {})).toBe(false);
	});

	test('false for non-function', () => {
		expect(isClassifierFactory({ [CLASSIFIER_FACTORY_BRAND]: true })).toBe(false);
		expect(isClassifierFactory(null)).toBe(false);
	});
});

describe('isClassifier', () => {
	test('true for object with correct shape', () => {
		const classifier = {
			id: 'c',
			needFacts: [],
			provideFacts: [],
			classify: async () => ({ facts: {} }),
		};
		expect(isClassifier(classifier)).toBe(true);
	});

	test('false if id is missing', () => {
		expect(isClassifier({ needFacts: [], provideFacts: [], classify: async () => ({ facts: {} }) })).toBe(false);
	});

	test('false if needFacts is not array', () => {
		expect(isClassifier({ id: 'c', needFacts: 'bad', provideFacts: [], classify: async () => ({ facts: {} }) })).toBe(
			false,
		);
	});

	test('false if provideFacts is not array', () => {
		expect(isClassifier({ id: 'c', needFacts: [], provideFacts: 'bad', classify: async () => ({ facts: {} }) })).toBe(
			false,
		);
	});

	test('false if classify is not a function', () => {
		expect(isClassifier({ id: 'c', needFacts: [], provideFacts: [] })).toBe(false);
	});

	test('false for null', () => {
		expect(isClassifier(null)).toBe(false);
	});
});
