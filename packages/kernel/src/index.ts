import type {
	AnyClassifier,
	AnyEnricher,
	Collector,
	FactRegistry,
	Finding,
	Rule,
	TokenUsage,
} from '@maat-tools/contracts';
import { generateFingerprint } from './fingerprint';

export { generateFingerprint };

type StoredCollector = {
	readonly id: string;
	readonly provideFacts: readonly (keyof FactRegistry)[];
	collect(options?: {
		requiredFactKeys?: Set<keyof FactRegistry>;
		readCache?: boolean;
		writeCache?: boolean;
	}): Promise<Partial<FactRegistry>>;
};

type StoredClassifier = {
	readonly id: string;
	readonly needFacts: readonly (keyof FactRegistry)[];
	readonly provideFacts: readonly (keyof FactRegistry)[];
	classify(
		facts?: Partial<FactRegistry>,
		options?: { useCache?: boolean; onTokenUsage?: (usage: TokenUsage) => void },
	): Promise<{ facts: Partial<FactRegistry> }>;
};

type StoredEnricher = {
	readonly id: string;
	readonly needFacts: readonly (keyof FactRegistry)[];
	readonly optionalNeedFacts?: readonly (keyof FactRegistry)[];
	readonly provideFacts: readonly (keyof FactRegistry)[];
	enrich(
		facts?: Partial<FactRegistry>,
		options?: { useCache?: boolean; onTokenUsage?: (usage: TokenUsage) => void },
	): Promise<{ facts: Partial<FactRegistry> }>;
};

type ExecutionPlan = {
	activeClassifiers: StoredClassifier[];
	activeEnrichers: StoredEnricher[];
	warnings: string[];
	requiredFactKeys: Set<keyof FactRegistry>;
};

export type KernelResult = {
	findings: Finding[];
	warnings?: string[];
};

export type KernelProgressEvent =
	| { type: 'collector:start'; collectorId: string; index: number; total: number }
	| { type: 'collector:done'; collectorId: string; index: number; total: number }
	| { type: 'enricher:start'; enricherId: string; index: number; total: number }
	| { type: 'enricher:done'; enricherId: string; index: number; total: number };

export class Kernel {
	private collectors: StoredCollector[] = [];
	private classifiers: StoredClassifier[] = [];
	private enrichers: StoredEnricher[] = [];
	private rules: Rule[] = [];

	public registerCollector<TKeys extends keyof FactRegistry>(collector: Collector<TKeys>): this {
		if (!collector.id || collector.id.trim() === '') {
			throw new Error('Collector must have a non-empty id');
		}
		if (this.collectors.some((c) => c.id === collector.id)) {
			throw new Error(`Collector with id "${collector.id}" is already registered`);
		}
		if (!Array.isArray(collector.provideFacts) || collector.provideFacts.length === 0) {
			throw new Error(`Collector "${collector.id}" must declare at least one fact in provideFacts`);
		}
		if (typeof collector.collect !== 'function') {
			throw new Error(`Collector "${collector.id}" must implement collect()`);
		}
		this.collectors.push(collector);

		return this;
	}

	public registerClassifier(classifier: AnyClassifier): this {
		if (!classifier.id || classifier.id.trim() === '') {
			throw new Error('Classifier must have a non-empty id');
		}
		if (this.classifiers.some((c) => c.id === classifier.id)) {
			throw new Error(`Classifier with id "${classifier.id}" is already registered`);
		}
		if (!Array.isArray(classifier.needFacts)) {
			throw new Error(`Classifier "${classifier.id}" must have a needFacts array`);
		}
		if (!Array.isArray(classifier.provideFacts) || classifier.provideFacts.length === 0) {
			throw new Error(`Classifier "${classifier.id}" must declare at least one fact in provideFacts`);
		}
		if (typeof classifier.classify !== 'function') {
			throw new Error(`Classifier "${classifier.id}" must implement classify()`);
		}
		this.classifiers.push(classifier);

		return this;
	}

	public registerEnricher(enricher: AnyEnricher): this {
		if (!enricher.id || enricher.id.trim() === '') {
			throw new Error('Enricher must have a non-empty id');
		}
		if (this.enrichers.some((e) => e.id === enricher.id)) {
			throw new Error(`Enricher with id "${enricher.id}" is already registered`);
		}
		if (!Array.isArray(enricher.needFacts)) {
			throw new Error(`Enricher "${enricher.id}" must have a needFacts array`);
		}
		if (!Array.isArray(enricher.provideFacts) || enricher.provideFacts.length === 0) {
			throw new Error(`Enricher "${enricher.id}" must declare at least one fact in provideFacts`);
		}
		if (typeof enricher.enrich !== 'function') {
			throw new Error(`Enricher "${enricher.id}" must implement enrich()`);
		}
		this.enrichers.push(enricher);

		return this;
	}

	public registerRule(rule: Rule): this {
		if (!rule.instanceId || rule.instanceId.trim() === '') {
			throw new Error('Rule must have a non-empty instanceId');
		}
		if (!rule.id || rule.id.trim() === '') {
			throw new Error('Rule must have a non-empty id');
		}
		if (this.rules.some((r) => r.instanceId === rule.instanceId)) {
			throw new Error(`Rule with instanceId "${rule.instanceId}" is already registered`);
		}
		if (!Array.isArray(rule.needFacts)) {
			throw new Error(`Rule "${rule.id}" must have a needFacts array`);
		}
		if (rule.needFacts.length === 0) {
			throw new Error(`Rule "${rule.id}" must declare at least one fact in needFacts`);
		}
		if (typeof rule.evaluate !== 'function') {
			throw new Error(`Rule "${rule.id}" must implement evaluate()`);
		}
		this.rules.push(rule);

		return this;
	}

	public getRuleById(id: string): Rule | undefined {
		return this.rules.find((r) => r.id === id);
	}

	public async run(options?: {
		useCache?: boolean;
		readCache?: boolean;
		writeCache?: boolean;
		onProgress?: (event: KernelProgressEvent) => void;
		onTokenUsage?: (usage: TokenUsage) => void;
	}): Promise<KernelResult> {
		let facts: Partial<FactRegistry> = {};
		let classifierFacts: Partial<FactRegistry> = {};
		const factsRequiringVerification = new Map<string, (keyof FactRegistry)[]>();
		const onProgress = options?.onProgress;
		const onTokenUsage = options?.onTokenUsage;
		const readCache = options?.readCache ?? options?.useCache ?? true;
		const writeCache = options?.writeCache ?? options?.useCache ?? true;

		if (this.rules.length === 0) {
			return { findings: [] };
		}

		const plan = this.resolveExecutionPlan();

		const collectedResults = await Promise.all(
			this.collectors.map(async (collector, i) => {
				onProgress?.({ type: 'collector:start', collectorId: collector.id, index: i, total: this.collectors.length });
				const collected = await collector.collect({
					requiredFactKeys: plan.requiredFactKeys,
					readCache,
					writeCache,
				});
				onProgress?.({ type: 'collector:done', collectorId: collector.id, index: i, total: this.collectors.length });

				return collected;
			}),
		);

		for (const collected of collectedResults) {
			facts = this.mergeFacts(facts, collected);
		}

		const classifierResults = await Promise.all(
			plan.activeClassifiers.map(async (classifier) => {
				if (classifier.needFacts.length === 0) {
					const classified = await classifier.classify(undefined, {
						useCache: options?.useCache ?? true,
						onTokenUsage,
					});
					factsRequiringVerification.set(classifier.id, [...classifier.provideFacts]);
					return classified;
				}

				const classified = await classifier.classify(
					Object.fromEntries(classifier.needFacts.map((key) => [key, facts[key]])),
					{ useCache: options?.useCache ?? true, onTokenUsage },
				);
				factsRequiringVerification.set(classifier.id, [...classifier.provideFacts]);
				return classified;
			}),
		);

		for (const classified of classifierResults) {
			classifierFacts = this.mergeFacts(classifierFacts, classified.facts);
		}

		const enricherResults = await Promise.all(
			plan.activeEnrichers.map(async (enricher, i) => {
				onProgress?.({ type: 'enricher:start', enricherId: enricher.id, index: i, total: plan.activeEnrichers.length });

				const enricherInput = this.buildEnricherInput(enricher, facts, classifierFacts);
				const enriched = await enricher.enrich(enricherInput, {
					useCache: options?.useCache ?? true,
					onTokenUsage,
				});
				factsRequiringVerification.set(enricher.id, [...enricher.provideFacts]);

				onProgress?.({
					type: 'enricher:done',
					enricherId: enricher.id,
					index: i,
					total: plan.activeEnrichers.length,
				});

				return { enriched, enricher };
			}),
		);

		for (const { enriched } of enricherResults) {
			facts = this.mergeFacts(facts, enriched.facts);
		}

		const factsRequiringVerificationEntries = [...factsRequiringVerification.entries()];
		const findingsByRule = await Promise.all(
			this.rules.map(async (rule) => {
				const hasFacts = rule.needFacts.every((key) => key in facts);
				if (!hasFacts) {
					return { findings: [], warnings: [] };
				}

				const { findings, warnings } = rule.evaluate(
					Object.fromEntries(rule.needFacts.map((key) => [key, facts[key]])) as unknown as FactRegistry,
				);

				const ruleNeedsVerification = rule.needFacts.flatMap((key) =>
					factsRequiringVerificationEntries
						.filter(([_, providedFacts]) => providedFacts.includes(key))
						.map(([enricherId]) => enricherId),
				);

				const result = findings.map(({ ruleIdentifier, ...rest }) => {
					const fingerprint = generateFingerprint(rule.id, ruleIdentifier);
					const base = {
						message: rest.message,
						ruleId: rule.id,
						instanceId: rule.instanceId,
						fingerprint,
						artifacts: rest.artifacts,
						...(rest.severity !== undefined ? { severity: rest.severity } : {}),
					};
					if (ruleNeedsVerification.length > 0) {
						if (typeof rest.codeHash !== 'string' || rest.codeHash.trim().length === 0) {
							throw new Error(
								`Probabilistic rule "${rule.id}" emitted finding "${fingerprint}" without a non-empty codeHash.`,
							);
						}
						const finding: Finding = {
							...base,
							requiresVerification: true,
							codeHash: rest.codeHash,
						};
						return finding;
					}
					const finding: Finding = {
						...base,
						requiresVerification: false,
						...(rest.codeHash !== undefined ? { codeHash: rest.codeHash } : {}),
					};
					return finding;
				});

				return { findings: result, warnings };
			}),
		);

		return {
			findings: this.deduplicateFindingsByFingerprint(findingsByRule.flatMap((r) => r.findings)),
			warnings: [...plan.warnings, ...findingsByRule.flatMap((r) => r.warnings ?? [])],
		};
	}

	private resolveExecutionPlan(): ExecutionPlan {
		const ruleNeededFacts = new Set<keyof FactRegistry>(this.rules.flatMap((rule) => rule.needFacts));
		const collectorProvidedFacts = new Set<keyof FactRegistry>(
			this.collectors.flatMap((collector) => collector.provideFacts),
		);

		const activeEnrichers = this.enrichers.filter((enricher) =>
			enricher.provideFacts.some((key) => ruleNeededFacts.has(key)),
		);
		const skippedEnrichers = this.enrichers.filter(
			(enricher) => !enricher.provideFacts.some((key) => ruleNeededFacts.has(key)),
		);

		const activeEnricherOptionalNeeds = new Set<keyof FactRegistry>(
			activeEnrichers.flatMap((enricher) => enricher.optionalNeedFacts ?? []),
		);
		const activeClassifiers = this.classifiers.filter((classifier) =>
			classifier.provideFacts.some((key) => activeEnricherOptionalNeeds.has(key)),
		);
		const skippedClassifiers = this.classifiers.filter(
			(classifier) => !classifier.provideFacts.some((key) => activeEnricherOptionalNeeds.has(key)),
		);

		const allClassifierProvidedFacts = new Set<keyof FactRegistry>(
			this.classifiers.flatMap((classifier) => classifier.provideFacts),
		);
		const activeEnricherProvidedFacts = new Set<keyof FactRegistry>(
			activeEnrichers.flatMap((enricher) => enricher.provideFacts),
		);
		const ruleAllowedFacts = new Set<keyof FactRegistry>([...collectorProvidedFacts, ...activeEnricherProvidedFacts]);

		const missingLines: string[] = [];
		for (const classifier of activeClassifiers) {
			for (const key of classifier.needFacts) {
				if (!collectorProvidedFacts.has(key)) {
					missingLines.push(
						`  - Classifier "${classifier.id}" requires "${String(key)}" (no registered collector provides it)`,
					);
				}
			}
		}
		for (const enricher of activeEnrichers) {
			for (const key of enricher.needFacts) {
				if (!collectorProvidedFacts.has(key)) {
					missingLines.push(
						`  - Enricher "${enricher.id}" requires "${String(key)}" (no registered collector provides it)`,
					);
				}
			}
		}
		for (const rule of this.rules) {
			for (const key of rule.needFacts) {
				if (!ruleAllowedFacts.has(key)) {
					missingLines.push(
						`  - Rule "${rule.id}" requires "${String(key)}" (no registered collector or enricher provides it)`,
					);
				}
			}
		}

		if (missingLines.length > 0) {
			throw new Error(`Missing required facts before execution:\n${missingLines.join('\n')}`);
		}

		const warnings: string[] = [];
		for (const classifier of skippedClassifiers) {
			warnings.push(this.formatSkipWarning('Classifier', classifier, collectorProvidedFacts));
		}
		for (const enricher of skippedEnrichers) {
			warnings.push(this.formatSkipWarning('Enricher', enricher, collectorProvidedFacts));
		}
		for (const enricher of activeEnrichers) {
			const missingOptional = (enricher.optionalNeedFacts ?? []).filter((key) => !allClassifierProvidedFacts.has(key));
			if (missingOptional.length > 0) {
				warnings.push(
					`Enricher "${enricher.id}" declares optional facts (${missingOptional.map(String).join(', ')}) that no registered classifier provides; running without classifier pre-filtering.`,
				);
			}
		}

		const requiredFactKeys = new Set<keyof FactRegistry>([
			...ruleNeededFacts,
			...activeClassifiers.flatMap((classifier) => classifier.needFacts),
			...activeEnrichers.flatMap((enricher) => enricher.needFacts),
		]);

		return { activeClassifiers, activeEnrichers, warnings, requiredFactKeys };
	}

	private formatSkipWarning(
		kind: 'Classifier' | 'Enricher',
		component: {
			readonly id: string;
			readonly needFacts: readonly (keyof FactRegistry)[];
			readonly provideFacts: readonly (keyof FactRegistry)[];
		},
		collectorProvidedFacts: Set<keyof FactRegistry>,
	): string {
		const providedList = component.provideFacts.map(String).join(', ');
		const missing = component.needFacts.filter((key) => !collectorProvidedFacts.has(key));
		const baseMessage = `${kind} "${component.id}" was skipped because no registered rule consumes its facts (${providedList}).`;
		if (missing.length === 0) {
			return baseMessage;
		}
		return `${baseMessage} Note: its required facts (${missing.map(String).join(', ')}) are not provided by any registered collector, so pre-check would fail if a rule consumed it.`;
	}

	private buildEnricherInput(
		enricher: StoredEnricher,
		collectorFacts: Partial<FactRegistry>,
		classifierFacts: Partial<FactRegistry>,
	): Partial<FactRegistry> | undefined {
		const presentOptionalKeys = (enricher.optionalNeedFacts ?? []).filter((key) => key in classifierFacts);
		if (enricher.needFacts.length === 0 && presentOptionalKeys.length === 0) {
			return undefined;
		}
		return Object.fromEntries([
			...enricher.needFacts.map((key) => [key, collectorFacts[key]]),
			...presentOptionalKeys.map((key) => [key, classifierFacts[key]]),
		]);
	}

	private deduplicateFindingsByFingerprint(findings: Finding[]): Finding[] {
		const findingsByFingerprint = new Map<string, Finding>();

		for (const finding of findings) {
			const existing = findingsByFingerprint.get(finding.fingerprint);
			if (existing) {
				existing.artifacts.push(...finding.artifacts);
			} else {
				findingsByFingerprint.set(finding.fingerprint, { ...finding, artifacts: [...finding.artifacts] });
			}
		}

		for (const finding of findingsByFingerprint.values()) {
			finding.artifacts.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
		}

		return Array.from(findingsByFingerprint.values());
	}

	private mergeFacts(target: Partial<FactRegistry>, source: Partial<FactRegistry>): Partial<FactRegistry> {
		const result = { ...target };

		for (const [key, value] of Object.entries(source)) {
			const existing = (result as Record<string, unknown>)[key];
			if (Array.isArray(existing) && Array.isArray(value)) {
				(result as Record<string, unknown>)[key] = [...existing, ...value];
			} else {
				(result as Record<string, unknown>)[key] = value;
			}
		}

		return result;
	}
}
