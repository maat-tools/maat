import {
	type AnyCollector,
	type CollectorRegistry,
	type EnricherRegistry,
	type FindingEvent,
	FindingStatus,
	type Insight,
	type LedgerEvent,
	type LedgerEventInput,
	type LedgerStorage,
	type LedgerStorageRegistry,
	type Rule,
	type RuleRegistry,
} from '@maat-tools/contracts';
import { generateId } from '@maat-tools/utils';

type RegistryTuples<R> = { [K in keyof R]: [K, R[K]] }[keyof R];

type OptionalConfigTuple<
	R,
	K extends keyof R,
> = /* biome-ignore lint/complexity/noBannedTypes: empty object check */ {} extends R[K] ? [K] | [K, R[K]] : [K, R[K]];
type RuleConfigTuples<R> = { [K in keyof R]: OptionalConfigTuple<R, K> }[keyof R];

export type CollectorEntry = keyof CollectorRegistry | RegistryTuples<CollectorRegistry> | AnyCollector;

export type RuleEntry = keyof RuleRegistry | RuleConfigTuples<RuleRegistry> | Rule;

export type EnricherEntry = keyof EnricherRegistry | RegistryTuples<EnricherRegistry>;

export type InsightEntry = (string & {}) | [string & {}, Record<string, unknown>] | Insight;

export type LedgerEntry = keyof LedgerStorageRegistry | RegistryTuples<LedgerStorageRegistry> | LedgerStorage;

export type MaatConfig = {
	check?: { strict: boolean };
	collectors: CollectorEntry[];
	enrichers?: EnricherEntry[];
	rules: RuleEntry[];
	insights?: InsightEntry[];
} & ({ ledger: LedgerEntry } | { ledger?: never });

export function defineConfig<const T extends MaatConfig>(config: T): T {
	return config;
}

export function rule<K extends keyof RuleRegistry>(
	id: K,
	...options: /* biome-ignore lint/complexity/noBannedTypes: empty object check */ {} extends RuleRegistry[K]
		? [options?: RuleRegistry[K]]
		: [options: RuleRegistry[K]]
): RuleEntry {
	return (options.length > 0 ? [id, options[0]] : id) as unknown as RuleEntry;
}

export type LedgerSnapshot = {
	readonly lastEntryId: string | null;
	readonly findings: Record<string, FindingEvent>;
};

const EMPTY_SNAPSHOT: LedgerSnapshot = {
	lastEntryId: null,
	findings: {},
};

export class Ledger {
	private readonly runId = generateId();
	private initialized = false;
	private cache: LedgerSnapshot = EMPTY_SNAPSHOT;

	public constructor(private readonly storage: LedgerStorage) {}

	public async initialize(): Promise<void> {
		if (this.initialized) {
			throw new Error('Ledger: already initialized');
		}
		await this.storage.initialize?.();
		const events = await this.storage.readAll();
		this.cache = events.reduce((snapshot, event) => this.applyEventLastWriteWins(snapshot, event), EMPTY_SNAPSHOT);
		this.initialized = true;
	}

	public async append(input: LedgerEventInput): Promise<void> {
		this.assertInitialized();

		const current = this.cache.findings[input.fingerprint];
		this.assertValidTransition(current, input);

		const event = this.stampEvent(input);
		await this.storage.append(event);
		this.cache = this.applyEventLastWriteWins(this.cache, event);
	}

	public async appendMany(inputs: readonly LedgerEventInput[]): Promise<void> {
		this.assertInitialized();

		if (inputs.length === 0) {
			return;
		}

		let nextSnapshot = this.cache;
		const stampedEvents: LedgerEvent[] = [];

		for (const input of inputs) {
			const current = nextSnapshot.findings[input.fingerprint];
			this.assertValidTransition(current, input);

			const event = this.stampEvent(input);
			stampedEvents.push(event);
			nextSnapshot = this.applyEventLastWriteWins(nextSnapshot, event);
		}

		await this.storage.appendMany(stampedEvents);
		this.cache = nextSnapshot;
	}

	public async getFindingByFingerprint(fingerprint: string): Promise<FindingEvent | null> {
		this.assertInitialized();
		return this.cache.findings[fingerprint] ?? null;
	}

	public async getNotBaselinedFindingsState(): Promise<FindingEvent[]> {
		this.assertInitialized();

		const now = Date.now();

		return Object.values(this.cache.findings).filter(
			(finding) =>
				finding.type === FindingStatus.OBSERVED ||
				(finding.type === FindingStatus.BASELINED && new Date(finding.expiresAt).getTime() <= now),
		);
	}

	public async getAllFindingsState(): Promise<FindingEvent[]> {
		this.assertInitialized();
		return Object.values(this.cache.findings);
	}

	private assertInitialized(): void {
		if (!this.initialized) {
			throw new Error('Ledger: not initialized');
		}
	}

	private stampEvent(input: LedgerEventInput): LedgerEvent {
		return { entryId: generateId(), runId: this.runId, ...input };
	}

	private assertValidTransition(current: LedgerEvent | undefined, input: LedgerEventInput): void {
		const doesNotExist = current === undefined;
		if (doesNotExist) {
			return;
		}

		const reObservation = input.type === FindingStatus.OBSERVED || input.type === FindingStatus.CANDIDATE;

		if (
			reObservation &&
			current.type === FindingStatus.BASELINED &&
			new Date(current.expiresAt).getTime() > Date.now()
		) {
			throw new Error(
				`invalid transition: finding "${current.fingerprint}" is baselined until ${current.expiresAt}; ` +
					`appending "${input.type}" would silently discard the baseline`,
			);
		}
	}

	private applyEventLastWriteWins(snapshot: LedgerSnapshot, event: LedgerEvent): LedgerSnapshot {
		return {
			lastEntryId: event.entryId,
			findings: { ...snapshot.findings, [event.fingerprint]: event },
		};
	}
}

export {
	type BrandedRuleBuilder,
	type Collector,
	defineCollector,
	defineEnricher,
	defineInsight,
	defineInsightSet,
	defineLedgerStorage,
	defineRule,
	defineRuleBuilder,
	defineRuleSet,
	type Enricher,
	type Insight,
	type InsightResult,
	type InsightSet,
	isEnricherFactory,
	isInsightFactory,
	isInsightSet,
	isLedgerStorage,
	isLedgerStorageFactory,
	isRuleBuilder,
	type LedgerStorage,
	type Rule,
	type RuleBuilder,
} from '@maat-tools/contracts';

export type {
	LLMConfig,
	LLMProvider,
} from '@maat-tools/utils';
