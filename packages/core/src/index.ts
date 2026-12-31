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

function invalidTransitionError(details: { fingerprint: string; reason: string }): Error {
	return new Error(`invalid transition: "${details.fingerprint}" — ${details.reason}`);
}

function parseTimestamp(value: string): number {
	return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

function assertFieldInvariants(input: LedgerEventInput, timestampMs: number): void {
	if (Number.isNaN(timestampMs)) {
		throw invalidTransitionError({
			fingerprint: input.fingerprint,
			reason: `invalid timestamp "${input.timestamp}" for "${input.type}"`,
		});
	}

	if (input.type === FindingStatus.REVOKED && (typeof input.reason !== 'string' || input.reason.trim().length === 0)) {
		throw invalidTransitionError({
			fingerprint: input.fingerprint,
			reason: `"${FindingStatus.REVOKED}" requires a non-empty reason`,
		});
	}

	if (input.type === FindingStatus.BASELINED) {
		const expiresAtMs = parseTimestamp(input.expiresAt);
		if (Number.isNaN(expiresAtMs) || expiresAtMs <= timestampMs) {
			throw invalidTransitionError({
				fingerprint: input.fingerprint,
				reason: `"${FindingStatus.BASELINED}" expiresAt "${input.expiresAt}" must be a valid date after timestamp "${input.timestamp}"`,
			});
		}
	}

	if (!hasDetectionPayloadInput(input)) {
		return;
	}

	const requiresVerification: boolean = input.requiresVerification;
	if (input.type === FindingStatus.OBSERVED && requiresVerification !== false) {
		throw invalidTransitionError({
			fingerprint: input.fingerprint,
			reason: `"${FindingStatus.OBSERVED}" detection requires requiresVerification to be false`,
		});
	}

	if (input.type === FindingStatus.CANDIDATE) {
		if (requiresVerification !== true) {
			throw invalidTransitionError({
				fingerprint: input.fingerprint,
				reason: `"${FindingStatus.CANDIDATE}" detection requires requiresVerification to be true`,
			});
		}
		if (typeof input.codeHash !== 'string' || input.codeHash.trim().length === 0) {
			throw invalidTransitionError({
				fingerprint: input.fingerprint,
				reason: `"${FindingStatus.CANDIDATE}" detection requires a non-empty codeHash`,
			});
		}
	}
}

type TransitionContext = {
	readonly input: LedgerEventInput;
	readonly current: FindingState;
	readonly isDetection: boolean;
	readonly isProbabilisticCodeHashChange: boolean;
	readonly timestampMs: number;
};

type TransitionCheck = (context: TransitionContext) => boolean;

const TRANSITION_RULES: Record<FindingStatus, TransitionCheck> = {
	[FindingStatus.CANDIDATE]: ({ input, isDetection, isProbabilisticCodeHashChange }) =>
		(input.type === FindingStatus.OBSERVED && !isDetection) ||
		input.type === FindingStatus.REVOKED ||
		(input.type === FindingStatus.CANDIDATE && isProbabilisticCodeHashChange),
	[FindingStatus.OBSERVED]: ({ input, isProbabilisticCodeHashChange }) =>
		input.type === FindingStatus.BASELINED ||
		input.type === FindingStatus.RESOLVED ||
		input.type === FindingStatus.REVOKED ||
		(input.type === FindingStatus.CANDIDATE && isProbabilisticCodeHashChange),
	[FindingStatus.BASELINED]: ({ input, current, isProbabilisticCodeHashChange, timestampMs }) => {
		const isActive = current.expiresAt !== undefined && parseTimestamp(current.expiresAt) > timestampMs;
		if (input.type === FindingStatus.RESOLVED || input.type === FindingStatus.REVOKED) {
			return true;
		}
		if (input.type === FindingStatus.CANDIDATE && isProbabilisticCodeHashChange) {
			return true;
		}
		if (!isActive && (input.type === FindingStatus.OBSERVED || input.type === FindingStatus.BASELINED)) {
			return true;
		}
		if (isActive && input.type === FindingStatus.OBSERVED) {
			throw new Error(
				`invalid transition: finding "${current.fingerprint}" is baselined until ${current.expiresAt}; ` +
					`appending "${input.type}" would silently discard the baseline`,
			);
		}
		return false;
	},
	[FindingStatus.RESOLVED]: ({ input, current, isDetection }) =>
		(input.type === FindingStatus.OBSERVED && isDetection && !current.requiresVerification) ||
		(input.type === FindingStatus.CANDIDATE && isDetection && current.requiresVerification),
	[FindingStatus.REVOKED]: ({ input, current, isDetection, isProbabilisticCodeHashChange }) =>
		(input.type === FindingStatus.OBSERVED && !isDetection && !current.requiresVerification) ||
		(input.type === FindingStatus.CANDIDATE && !isDetection && current.requiresVerification) ||
		(input.type === FindingStatus.CANDIDATE && isProbabilisticCodeHashChange),
};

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
			const prior = folded.get(event.fingerprint);
			this.assertValidTransition(event, prior);
			folded.set(event.fingerprint, this.materializeState(event, prior));
		}
		this.cache = folded;
		this.initialized = true;
	}

	public async append(input: LedgerEventInput): Promise<void> {
		this.assertInitialized();

		const current = this.cache.get(input.fingerprint);
		this.assertValidTransition(input, current);

		const event = this.stampEvent(input);
		await this.storage.append(event);
		this.cache.set(event.fingerprint, this.materializeState(event, current));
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
			this.assertValidTransition(input, current);

			const event = this.stampEvent(input);
			stampedEvents.push(event);
			staged.set(event.fingerprint, this.materializeState(event, current));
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

	private assertValidTransition(input: LedgerEventInput, current: FindingState | undefined): void {
		const timestampMs = parseTimestamp(input.timestamp);
		assertFieldInvariants(input, timestampMs);

		if (current === undefined) {
			if (!hasDetectionPayloadInput(input)) {
				throw orphanTransitionError(input.type, input.fingerprint);
			}
			return;
		}

		const isDetection = hasDetectionPayloadInput(input);
		if (isDetection && input.requiresVerification !== current.requiresVerification) {
			throw invalidTransitionError({
				fingerprint: input.fingerprint,
				reason: `cannot transition "${current.type}" to "${input.type}" with mismatched requiresVerification`,
			});
		}

		const codeHashChanged =
			isDetection && input.type === FindingStatus.CANDIDATE && input.codeHash !== current.codeHash;
		const isProbabilisticCodeHashChange = current.requiresVerification === true && codeHashChanged;

		const isAllowed = TRANSITION_RULES[current.type]({
			input,
			current,
			isDetection,
			isProbabilisticCodeHashChange,
			timestampMs,
		});

		if (!isAllowed) {
			throw invalidTransitionError({
				fingerprint: input.fingerprint,
				reason: `cannot transition "${current.type}" to "${input.type}"`,
			});
		}
	}

	private materializeState(event: LedgerEvent, prior: FindingState | undefined): FindingState {
		if (hasDetectionPayload(event)) {
			const base = {
				entryId: event.entryId,
				runId: event.runId,
				timestamp: event.timestamp,
				fingerprint: event.fingerprint,
				type: event.type,
				ruleId: event.ruleId,
				instanceId: event.instanceId,
				message: event.message,
				artifacts: event.artifacts,
				...(event.reason !== undefined ? { reason: event.reason } : {}),
			};
			if (event.requiresVerification) {
				return {
					...base,
					requiresVerification: true,
					codeHash: event.codeHash,
				};
			}
			return {
				...base,
				requiresVerification: false,
				...(event.codeHash !== undefined ? { codeHash: event.codeHash } : {}),
			};
		}

		if (!prior) {
			throw orphanTransitionError(event.type, event.fingerprint);
		}

		const base = {
			entryId: event.entryId,
			runId: event.runId,
			timestamp: event.timestamp,
			fingerprint: event.fingerprint,
			type: event.type,
			ruleId: prior.ruleId,
			instanceId: prior.instanceId,
			message: prior.message,
			artifacts: prior.artifacts,
			...(event.reason !== undefined ? { reason: event.reason } : {}),
			...(event.type === FindingStatus.BASELINED ? { expiresAt: event.expiresAt } : {}),
		};
		if (prior.requiresVerification) {
			return {
				...base,
				requiresVerification: true,
				codeHash: prior.codeHash,
			};
		}
		return {
			...base,
			requiresVerification: false,
			...(prior.codeHash !== undefined ? { codeHash: prior.codeHash } : {}),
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
