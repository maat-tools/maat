import type { Artifact } from './types';

export const LEDGER_STORAGE_FACTORY_BRAND = Symbol.for('maat.LedgerStorageFactory');
export const LOGGER_BRAND = Symbol.for('maat.Logger');

export interface Logger {
	readonly [LOGGER_BRAND]: true;
	warn(message: string): void;
}

export type PluginContext = {
	readonly rootDir: string;
	readonly logger: Logger;
};

export const FindingStatus = {
	OBSERVED: 'finding.observed',
	CANDIDATE: 'finding.candidate',
	BASELINED: 'finding.baselined',
	RESOLVED: 'finding.resolved',
	REVOKED: 'finding.revoked',
} as const;

export type FindingStatus = (typeof FindingStatus)[keyof typeof FindingStatus];

export type LedgerEntryBase = {
	readonly entryId: string;
	readonly runId: string;
	readonly timestamp: string;
	readonly fingerprint: string;
};

type WithoutEntryId<T> = T extends unknown ? Omit<T, 'entryId' | 'runId'> : never;

export type FindingDetectionPayload = {
	readonly ruleId: string;
	readonly instanceId: string;
	readonly message: string;
	readonly artifacts: readonly Artifact[];
	readonly requiresVerification: boolean;
	readonly codeHash?: string;
};

export type FindingObservedEvent =
	| (LedgerEntryBase &
			FindingDetectionPayload & {
				readonly type: typeof FindingStatus.OBSERVED;
				readonly requiresVerification: false;
				readonly reason?: string;
			})
	| (LedgerEntryBase & {
			readonly type: typeof FindingStatus.OBSERVED;
			readonly reason?: string;
	  });

export type FindingBaselinedEvent = LedgerEntryBase & {
	readonly type: typeof FindingStatus.BASELINED;
	readonly expiresAt: string;
	readonly reason?: string;
};

export type FindingResolvedEvent = LedgerEntryBase & {
	readonly type: typeof FindingStatus.RESOLVED;
	readonly reason?: string;
};

export type FindingCandidateEvent =
	| (LedgerEntryBase &
			FindingDetectionPayload & {
				readonly type: typeof FindingStatus.CANDIDATE;
				readonly requiresVerification: true;
				readonly codeHash: string;
				readonly reason?: string;
			})
	| (LedgerEntryBase & {
			readonly type: typeof FindingStatus.CANDIDATE;
			readonly reason?: string;
	  });

export type FindingRevokedEvent = LedgerEntryBase & {
	readonly type: typeof FindingStatus.REVOKED;
	readonly reason: string;
};

export type FindingEvent =
	| FindingObservedEvent
	| FindingBaselinedEvent
	| FindingResolvedEvent
	| FindingCandidateEvent
	| FindingRevokedEvent;

export type LedgerEvent = FindingEvent;

export type LedgerEventInput = WithoutEntryId<LedgerEvent>;

type FindingStateBase = LedgerEntryBase & {
	readonly type: FindingStatus;
	readonly ruleId: string;
	readonly instanceId: string;
	readonly message: string;
	readonly artifacts: readonly Artifact[];
	readonly reason?: string;
	readonly expiresAt?: string;
};

export type FindingState =
	| (FindingStateBase & {
			readonly requiresVerification: true;
			readonly codeHash: string;
	  })
	| (FindingStateBase & {
			readonly requiresVerification: false;
			readonly codeHash?: string;
	  });

export interface LedgerStorage {
	initialize?(): Promise<void>;
	readAll(): Promise<LedgerEvent[]>;
	append(event: LedgerEvent): Promise<void>;
	appendMany(events: readonly LedgerEvent[]): Promise<void>;
}

export type LedgerStorageFactory<TConfig = Record<string, never>> = (
	config: TConfig,
	context: PluginContext,
) => LedgerStorage;

export type BrandedLedgerStorageFactory<TConfig = Record<string, never>> = LedgerStorageFactory<TConfig> & {
	readonly [LEDGER_STORAGE_FACTORY_BRAND]: true;
};

export function defineLedgerStorage<TConfig>(
	factory: LedgerStorageFactory<TConfig>,
): BrandedLedgerStorageFactory<TConfig> {
	return Object.assign(factory, {
		[LEDGER_STORAGE_FACTORY_BRAND]: true as const,
	});
}

export function isLedgerStorageFactory(fn: unknown): fn is BrandedLedgerStorageFactory<unknown> {
	return typeof fn === 'function' && LEDGER_STORAGE_FACTORY_BRAND in fn && fn[LEDGER_STORAGE_FACTORY_BRAND] === true;
}

export function isLedgerStorage(obj: unknown): obj is LedgerStorage {
	if (typeof obj !== 'object' || obj === null) {
		return false;
	}

	const hasValidInitialize =
		!('initialize' in obj) || obj.initialize === undefined || typeof obj.initialize === 'function';

	return (
		hasValidInitialize &&
		'readAll' in obj &&
		typeof obj.readAll === 'function' &&
		'append' in obj &&
		typeof obj.append === 'function' &&
		'appendMany' in obj &&
		typeof obj.appendMany === 'function'
	);
}
