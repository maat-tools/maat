import type { FactRegistry } from '../registry';
import type { PluginContext } from './ledger';
import type { TokenUsage } from './token-usage';

export const ENRICHER_FACTORY_BRAND = Symbol.for('maat.EnricherFactory');

export type EnricherFactory<
	TConfig,
	TNeeds extends keyof FactRegistry = keyof FactRegistry,
	TProduces extends keyof FactRegistry = keyof FactRegistry,
	TOptionalNeeds extends keyof FactRegistry = never,
> = (config: TConfig, context: PluginContext) => Enricher<TNeeds, TProduces, TOptionalNeeds>;

export type EnricherOptions = {
	useCache?: boolean;
	onTokenUsage?: (usage: TokenUsage) => void;
};
export interface Enricher<
	TNeeds extends keyof FactRegistry = keyof FactRegistry,
	TProduces extends keyof FactRegistry = keyof FactRegistry,
	TOptionalNeeds extends keyof FactRegistry = never,
> {
	readonly id: string;
	readonly needFacts: readonly TNeeds[];
	readonly optionalNeedFacts?: readonly TOptionalNeeds[];
	readonly provideFacts: readonly TProduces[];
	enrich(
		facts?: { [K in TNeeds]: FactRegistry[K] } & { [K in TOptionalNeeds]?: FactRegistry[K] },
		options?: EnricherOptions,
	): Promise<{ facts: { [K in TProduces]: FactRegistry[K] } }>;
}

export type AnyEnricher = {
	readonly id: string;
	readonly needFacts: readonly (keyof FactRegistry)[];
	readonly optionalNeedFacts?: readonly (keyof FactRegistry)[];
	readonly provideFacts: readonly (keyof FactRegistry)[];
	enrich(facts?: Partial<FactRegistry>, options?: EnricherOptions): Promise<{ facts: Partial<FactRegistry> }>;
};

export type BrandedEnricherFactory<
	TConfig,
	TNeeds extends keyof FactRegistry = keyof FactRegistry,
	TProduces extends keyof FactRegistry = keyof FactRegistry,
	TOptionalNeeds extends keyof FactRegistry = never,
> = EnricherFactory<TConfig, TNeeds, TProduces, TOptionalNeeds> & {
	readonly [ENRICHER_FACTORY_BRAND]: true;
};

export function defineEnricher<
	TConfig,
	TNeeds extends keyof FactRegistry = keyof FactRegistry,
	TProduces extends keyof FactRegistry = keyof FactRegistry,
	TOptionalNeeds extends keyof FactRegistry = never,
>(
	factory: EnricherFactory<TConfig, TNeeds, TProduces, TOptionalNeeds>,
): BrandedEnricherFactory<TConfig, TNeeds, TProduces, TOptionalNeeds> {
	return Object.assign(factory, { [ENRICHER_FACTORY_BRAND]: true as const });
}

export function isEnricherFactory(
	fn: unknown,
): fn is BrandedEnricherFactory<unknown, keyof FactRegistry, keyof FactRegistry> {
	return typeof fn === 'function' && (fn as unknown as Record<symbol, unknown>)[ENRICHER_FACTORY_BRAND] === true;
}

export function isEnricher(obj: unknown): obj is AnyEnricher {
	return (
		typeof obj === 'object' &&
		obj !== null &&
		typeof (obj as Enricher<keyof FactRegistry, keyof FactRegistry>).id === 'string' &&
		Array.isArray((obj as Enricher<keyof FactRegistry, keyof FactRegistry>).needFacts) &&
		Array.isArray((obj as Enricher<keyof FactRegistry, keyof FactRegistry>).provideFacts) &&
		typeof (obj as Enricher<keyof FactRegistry, keyof FactRegistry>).enrich === 'function'
	);
}
