import {
	type AnyClassifier,
	type AnyCollector,
	type AnyEnricher,
	type BrandedRuleBundle,
	type ClassifierRegistry,
	type CollectorRegistry,
	type EnricherRegistry,
	type FindingDetectionPayload,
	type FindingState,
	FindingStatus,
	type Insight,
	type InsightRegistry,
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

export type RuleEntry = keyof RuleRegistry | RuleConfigTuples<RuleRegistry> | Rule | BrandedRuleBundle;

export type ClassifierEntry = keyof ClassifierRegistry | RegistryTuples<ClassifierRegistry> | AnyClassifier;

export type EnricherEntry = keyof EnricherRegistry | RegistryTuples<EnricherRegistry> | AnyEnricher;

export type InsightEntry = keyof InsightRegistry | RegistryTuples<InsightRegistry> | Insight;

export type LedgerEntry = keyof LedgerStorageRegistry | RegistryTuples<LedgerStorageRegistry> | LedgerStorage;

export type MaatConfig = {
	check?: { strict: boolean };
	collectors: CollectorEntry[];
	classifiers?: ClassifierEntry[];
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

type DetectionEvent = Extract<LedgerEvent, FindingDetectionPayload>;
type DetectionEventInput = Extract<LedgerEventInput, FindingDetectionPayload>;

function hasDetectionPayload(event: LedgerEvent): event is DetectionEvent {
	return 'ruleId' in event;
}

function hasDetectionPayloadInput(input: LedgerEventInput): input is DetectionEventInput {
	return 'ruleId' in input;
}

function orphanTransitionError(type: string, fingerprint: string): Error {
	return new Error(
		`invalid transition: cannot apply "${type}" to "${fingerprint}" without a prior detection event. ` +
			`Check the ledger file for manual edits or a broken Git merge affecting "${fingerprint}", ` +
			'and restore the missing detection event from Git history or remove the orphan line.',
	);
}

export class Ledger {
	private readonly runId = generateId();
	private initialized = false;
	private cache = new Map<string, FindingState>();

	public constructor(private readonly storage: LedgerStorage) {}

	public async initialize(): Promise<void> {
		if (this.initialized) {
			throw new Error('Ledger: already initialized');
		}
		await this.storage.initialize?.();
		const events = await this.storage.readAll();
		const folded = new Map<string, FindingState>();
		for (const event of events) {
			folded.set(event.fingerprint, this.materializeState(folded.get(event.fingerprint), event));
		}
		this.cache = folded;
		this.initialized = true;
	}

	public async append(input: LedgerEventInput): Promise<void> {
		this.assertInitialized();

		const current = this.cache.get(input.fingerprint);
		this.assertValidTransition(current, input);

		const event = this.stampEvent(input);
		await this.storage.append(event);
		this.cache.set(event.fingerprint, this.materializeState(current, event));
	}

	public async appendMany(inputs: readonly LedgerEventInput[]): Promise<void> {
		this.assertInitialized();

		if (inputs.length === 0) {
			return;
		}

		const staged = new Map<string, FindingState>();
		const stampedEvents: LedgerEvent[] = [];

		for (const input of inputs) {
			const current = staged.get(input.fingerprint) ?? this.cache.get(input.fingerprint);
			this.assertValidTransition(current, input);

			const event = this.stampEvent(input);
			stampedEvents.push(event);
			staged.set(event.fingerprint, this.materializeState(current, event));
		}

		await this.storage.appendMany(stampedEvents);
		for (const [fingerprint, state] of staged) {
			this.cache.set(fingerprint, state);
		}
	}

	public async getFindingByFingerprint(fingerprint: string): Promise<FindingState | null> {
		this.assertInitialized();
		return this.cache.get(fingerprint) ?? null;
	}

	public async getNotBaselinedFindingsState(): Promise<FindingState[]> {
		this.assertInitialized();

		const now = Date.now();

		return [...this.cache.values()].filter(
			(finding) =>
				finding.type === FindingStatus.OBSERVED ||
				(finding.type === FindingStatus.BASELINED &&
					finding.expiresAt !== undefined &&
					new Date(finding.expiresAt).getTime() <= now),
		);
	}

	public async getAllFindingsState(): Promise<FindingState[]> {
		this.assertInitialized();
		return [...this.cache.values()];
	}

	public async getAllEvents(): Promise<LedgerEvent[]> {
		this.assertInitialized();
		return this.storage.readAll();
	}

	private assertInitialized(): void {
		if (!this.initialized) {
			throw new Error('Ledger: not initialized');
		}
	}

	private stampEvent(input: LedgerEventInput): LedgerEvent {
		return { entryId: generateId(), runId: this.runId, ...input };
	}

	private assertValidTransition(current: FindingState | undefined, input: LedgerEventInput): void {
		if (current === undefined) {
			if (!hasDetectionPayloadInput(input)) {
				throw orphanTransitionError(input.type, input.fingerprint);
			}
			return;
		}

		const reObservation = input.type === FindingStatus.OBSERVED || input.type === FindingStatus.CANDIDATE;

		if (
			reObservation &&
			current.type === FindingStatus.BASELINED &&
			current.expiresAt !== undefined &&
			new Date(current.expiresAt).getTime() > Date.now()
		) {
			throw new Error(
				`invalid transition: finding "${current.fingerprint}" is baselined until ${current.expiresAt}; ` +
					`appending "${input.type}" would silently discard the baseline`,
			);
		}
	}

	private materializeState(prior: FindingState | undefined, event: LedgerEvent): FindingState {
		if (hasDetectionPayload(event)) {
			return {
				entryId: event.entryId,
				runId: event.runId,
				timestamp: event.timestamp,
				fingerprint: event.fingerprint,
				type: event.type,
				ruleId: event.ruleId,
				instanceId: event.instanceId,
				message: event.message,
				artifacts: event.artifacts,
				requiresVerification: event.requiresVerification,
				...(event.codeHash !== undefined ? { codeHash: event.codeHash } : {}),
				...(event.reason !== undefined ? { reason: event.reason } : {}),
			};
		}

		if (!prior) {
			throw orphanTransitionError(event.type, event.fingerprint);
		}

		return {
			entryId: event.entryId,
			runId: event.runId,
			timestamp: event.timestamp,
			fingerprint: event.fingerprint,
			type: event.type,
			ruleId: prior.ruleId,
			instanceId: prior.instanceId,
			message: prior.message,
			artifacts: prior.artifacts,
			requiresVerification: prior.requiresVerification,
			...(prior.codeHash !== undefined ? { codeHash: prior.codeHash } : {}),
			...(event.reason !== undefined ? { reason: event.reason } : {}),
			...(event.type === FindingStatus.BASELINED ? { expiresAt: event.expiresAt } : {}),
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
	LOGGER_BRAND,
	type Logger,
	type PluginContext,
	type Rule,
	type RuleBuilder,
} from '@maat-tools/contracts';

export type {
	LLMConfig,
	LLMProvider,
} from '@maat-tools/utils';
