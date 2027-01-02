import type { FactRegistry } from '../registry';
import type { PluginContext } from './ledger';
import type { TokenUsage } from './token-usage';

export const CLASSIFIER_FACTORY_BRAND = Symbol.for('maat.ClassifierFactory');

export type ClassifierFactory<
	TConfig,
	TNeeds extends keyof FactRegistry = keyof FactRegistry,
	TProduces extends keyof FactRegistry = keyof FactRegistry,
> = (config: TConfig, context: PluginContext) => Classifier<TNeeds, TProduces>;

export type ClassifierOptions = {
	useCache?: boolean;
	onTokenUsage?: (usage: TokenUsage) => void;
};

export interface Classifier<
	TNeeds extends keyof FactRegistry = keyof FactRegistry,
	TProduces extends keyof FactRegistry = keyof FactRegistry,
> {
	readonly id: string;
	readonly needFacts: readonly TNeeds[];
	readonly provideFacts: readonly TProduces[];
	classify(
		facts?: { [K in TNeeds]: FactRegistry[K] },
		options?: ClassifierOptions,
	): Promise<{ facts: { [K in TProduces]: FactRegistry[K] } }>;
}

export type AnyClassifier = {
	readonly id: string;
	readonly needFacts: readonly (keyof FactRegistry)[];
	readonly provideFacts: readonly (keyof FactRegistry)[];
	classify(facts?: Partial<FactRegistry>, options?: ClassifierOptions): Promise<{ facts: Partial<FactRegistry> }>;
};

export type BrandedClassifierFactory<
	TConfig,
	TNeeds extends keyof FactRegistry = keyof FactRegistry,
	TProduces extends keyof FactRegistry = keyof FactRegistry,
> = ClassifierFactory<TConfig, TNeeds, TProduces> & {
	readonly [CLASSIFIER_FACTORY_BRAND]: true;
};

export function defineClassifier<
	TConfig,
	TNeeds extends keyof FactRegistry = keyof FactRegistry,
	TProduces extends keyof FactRegistry = keyof FactRegistry,
>(factory: ClassifierFactory<TConfig, TNeeds, TProduces>): BrandedClassifierFactory<TConfig, TNeeds, TProduces> {
	return Object.assign(factory, { [CLASSIFIER_FACTORY_BRAND]: true as const });
}

export function isClassifierFactory(
	fn: unknown,
): fn is BrandedClassifierFactory<unknown, keyof FactRegistry, keyof FactRegistry> {
	return typeof fn === 'function' && CLASSIFIER_FACTORY_BRAND in fn && fn[CLASSIFIER_FACTORY_BRAND] === true;
}

export function isClassifier(obj: unknown): obj is AnyClassifier {
	return (
		typeof obj === 'object' &&
		obj !== null &&
		'id' in obj &&
		typeof obj.id === 'string' &&
		'needFacts' in obj &&
		Array.isArray(obj.needFacts) &&
		'provideFacts' in obj &&
		Array.isArray(obj.provideFacts) &&
		'classify' in obj &&
		typeof obj.classify === 'function'
	);
}
