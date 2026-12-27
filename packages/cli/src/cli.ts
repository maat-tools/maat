import {
	type Insight,
	isClassifier,
	isClassifierFactory,
	isCollector,
	isCollectorFactory,
	isEnricher,
	isEnricherFactory,
	isInsight,
	isInsightFactory,
	isInsightSet,
	isLedgerStorage,
	isLedgerStorageFactory,
	isRule,
	isRuleBundle,
	isRuleFactory,
	isRuleSet,
	LOGGER_BRAND,
	type Logger,
	type PluginContext,
} from '@maat-tools/contracts';
import { Ledger, type MaatConfig } from '@maat-tools/core';
import { Kernel } from '@maat-tools/kernel';
import { getFileURL, requireFile, resolveModule, StdoutPresenter } from '@maat-tools/utils';
import { Command } from 'commander';
import type { MaatCommand } from './commands';
import { Baseline } from './commands/baseline';
import { Check } from './commands/check';
import { Resolve } from './commands/resolve';
import { Verify } from './commands/verify';
import { Visualize } from './commands/visualize';
import { loadMaatConfig } from './config';
import { formatElapsedTime } from './format';

function readPackageVersion(): string {
	const pkg: unknown = requireFile('../package.json', import.meta.url);
	if (typeof pkg !== 'object' || pkg === null || !('version' in pkg) || typeof pkg.version !== 'string') {
		throw new Error('Could not read package version from package.json');
	}
	return pkg.version;
}

const version = readPackageVersion();

type PluginEntry = string | [string, Record<string, unknown>];

function resolveEntry(entry: PluginEntry): [string, Record<string, unknown>] {
	return typeof entry === 'string' ? [entry, {}] : entry;
}

function isPluginEntry(entry: unknown): entry is PluginEntry {
	return (
		typeof entry === 'string' ||
		(Array.isArray(entry) &&
			entry.length === 2 &&
			typeof entry[0] === 'string' &&
			typeof entry[1] === 'object' &&
			entry[1] !== null)
	);
}

function isHelpOrVersionRequest(argv: string[]): boolean {
	return argv.includes('--help') || argv.includes('-h') || argv.includes('--version') || argv.includes('-V');
}

const defaultStrictness = { strict: true };

function createCliLogger(presenter: StdoutPresenter, argv: string[]): Logger {
	const enabled = !argv.includes('--silent') && !argv.includes('--json');
	return {
		[LOGGER_BRAND]: true,
		warn(message: string) {
			if (enabled) {
				presenter.warn(`${message}\n`);
			}
		},
	};
}

export class MaatCLI {
	private program: Command = new Command();
	private kernel: Kernel = new Kernel();
	private ledger: Ledger | null = null;
	private insights: Insight[] = [];
	private presenter: StdoutPresenter = new StdoutPresenter();
	private configFilePath = '';
	private resolvedPluginPaths = new Set<string>();

	public constructor() {
		this.program
			.name('maat')
			.description('Check configured codebase rules and track findings and decisions over time')
			.version(version)
			.option('-c, --config <path>', 'Path to a maat config file');
	}

	public async run(argv = process.argv) {
		if (isHelpOrVersionRequest(argv)) {
			this.registerNoopCommands();
			await this.program.parseAsync(argv);
			return;
		}
		const cliArguments = argv.slice(2);

		const loadedConfig = await loadMaatConfig({
			argv: cliArguments,
			cwd: process.cwd(),
			env: process.env,
		});

		this.configFilePath = loadedConfig.filePath;

		if (loadedConfig.config.collectors.length === 0) {
			this.presenter.error('No collectors configured.\n');
			process.exit(1);
		}
		if (loadedConfig.config.rules.length === 0) {
			this.presenter.error('No rules configured.\n');
			process.exit(1);
		}

		const pluginContext: PluginContext = {
			rootDir: loadedConfig.rootDir,
			logger: createCliLogger(this.presenter, argv),
		};

		await this.registerCollectors(loadedConfig.config, pluginContext);
		await this.registerClassifiers(loadedConfig.config, pluginContext);
		await this.registerEnrichers(loadedConfig.config, pluginContext);
		await this.registerRules(loadedConfig.config);
		await this.configureInsights(loadedConfig.config);
		await this.configureLedger(loadedConfig.config, pluginContext);

		if (!this.ledger) {
			this.presenter.warn('No ledger configured. Ledger-backed commands will require a ledger before they can run.\n');
		}

		this.registerCommands(loadedConfig.config);

		const commandName = cliArguments.find((a) => !a.startsWith('-'));
		const trackPerformance = commandName && !argv.includes('--silent') && !argv.includes('--json');
		const start = trackPerformance ? performance.now() : null;

		await this.program.parseAsync(argv);

		if (trackPerformance && start !== null) {
			this.trackPerformance(commandName, start);
		}
	}

	private trackPerformance(commandName: string, start: number) {
		const elapsed = performance.now() - start;
		this.presenter.log(`\n${commandName} took ${formatElapsedTime(elapsed)}\n`);
	}

	private registerNoopCommands() {
		this.registerCommands({ collectors: [], rules: [] });
	}

	private registerCommands(maatConfig: MaatConfig) {
		const config = { ...maatConfig, check: maatConfig.check ?? defaultStrictness };
		const args = [this.program, config, this.kernel, this.insights, this.presenter, this.ledger] as const;

		const commands: MaatCommand[] = [
			new Check(...args),
			new Baseline(...args),
			new Resolve(...args),
			new Verify(...args),
			new Visualize(...args),
		];

		for (const command of commands) {
			command.register();
		}
	}

	private resolvePluginUrl(id: string): string {
		const resolved = resolveModule(this.configFilePath, id);
		return getFileURL(resolved);
	}

	private resolvePlugin(id: string): string {
		const fileUrl = this.resolvePluginUrl(id);
		if (this.resolvedPluginPaths.has(fileUrl)) {
			throw new Error(`Plugin "${id}" is already registered`);
		}
		this.resolvedPluginPaths.add(fileUrl);

		return fileUrl;
	}

	private async registerCollectors(maatConfig: MaatConfig, pluginContext: PluginContext) {
		for (const entry of maatConfig.collectors) {
			if (isCollector(entry)) {
				this.kernel.registerCollector(entry);
				continue;
			}

			if (!isPluginEntry(entry)) {
				throw new Error('Invalid collector configuration entry. Provide a Collector instance or a plugin identifier.');
			}

			const [collectorId, options] = resolveEntry(entry);
			const factory = (await import(this.resolvePlugin(collectorId))).default;

			if (!isCollectorFactory(factory)) {
				throw new Error(
					`Plugin "${collectorId}" default export is not a valid CollectorFactory. ` +
						`Use defineCollector() from @maat-tools/contracts to define it.`,
				);
			}

			const collector = factory(options, pluginContext);

			if (!isCollector(collector)) {
				throw new Error(
					`Plugin "${collectorId}" factory did not return a valid Collector. ` +
						`Ensure the returned object has id, provideFacts, and collect().`,
				);
			}

			this.kernel.registerCollector(collector);
		}
	}

	private async registerClassifiers(maatConfig: MaatConfig, pluginContext: PluginContext) {
		for (const entry of maatConfig.classifiers ?? []) {
			if (isClassifier(entry)) {
				this.kernel.registerClassifier(entry);
				continue;
			}

			if (!isPluginEntry(entry)) {
				throw new Error(
					'Invalid classifier configuration entry. Provide a Classifier instance or a plugin identifier.',
				);
			}

			const [classifierId, options] = resolveEntry(entry);
			const factory = (await import(this.resolvePlugin(classifierId))).default;

			if (!isClassifierFactory(factory)) {
				throw new Error(
					`Plugin "${classifierId}" default export is not a valid ClassifierFactory. ` +
						`Use defineClassifier() from @maat-tools/contracts to define it.`,
				);
			}

			const classifier = factory(options, pluginContext);

			if (!isClassifier(classifier)) {
				throw new Error(
					`Plugin "${classifierId}" factory did not return a valid Classifier. ` +
						`Ensure the returned object has id, needFacts, provideFacts, and classify().`,
				);
			}

			this.kernel.registerClassifier(classifier);
		}

		for (const ruleEntry of maatConfig.rules) {
			if (isRuleBundle(ruleEntry) && ruleEntry.classifier) {
				this.kernel.registerClassifier(ruleEntry.classifier);
			}
		}
	}

	private async registerRules(maatConfig: MaatConfig) {
		for (const ruleEntry of maatConfig.rules) {
			if (isRuleBundle(ruleEntry)) {
				this.kernel.registerRule(ruleEntry.rule);
				continue;
			}

			if (isRule(ruleEntry)) {
				this.kernel.registerRule(ruleEntry);
				continue;
			}

			if (!isPluginEntry(ruleEntry)) {
				throw new Error(
					'Invalid rule configuration entry. Provide a Rule instance, a branded RuleBundle from defineRuleBundle(), or a plugin identifier.',
				);
			}

			const [ruleId, options] = resolveEntry(ruleEntry);
			const exported = (await import(this.resolvePluginUrl(ruleId))).default;

			if (!isRuleFactory(exported) && !isRuleSet(exported)) {
				throw new Error(
					`Plugin "${ruleId}" default export is not a valid RuleFactory or RuleSet. ` +
						`Use defineRule() or defineRuleSet() from @maat-tools/contracts to define it.`,
				);
			}

			if (isRuleFactory(exported)) {
				const rule = exported(options);
				if (!isRule(rule)) {
					throw new Error(
						`Plugin "${ruleId}" factory did not return a valid Rule. ` +
							`Ensure the returned object has id, needs, and evaluate().`,
					);
				}

				this.kernel.registerRule(rule);
			}

			if (isRuleSet(exported)) {
				for (const factory of exported.factories) {
					this.kernel.registerRule(factory(options));
				}
			}
		}
	}

	private async registerEnrichers(maatConfig: MaatConfig, pluginContext: PluginContext) {
		for (const entry of maatConfig.enrichers ?? []) {
			if (isEnricher(entry)) {
				this.kernel.registerEnricher(entry);
				continue;
			}

			if (!isPluginEntry(entry)) {
				throw new Error('Invalid enricher configuration entry. Provide an Enricher instance or a plugin identifier.');
			}

			const [enricherId, options] = resolveEntry(entry);
			const factory = (await import(this.resolvePlugin(enricherId))).default;

			if (!isEnricherFactory(factory)) {
				throw new Error(
					`Plugin "${enricherId}" default export is not a valid EnricherFactory. ` +
						`Use defineEnricher() from @maat-tools/contracts to define it.`,
				);
			}

			const enricher = factory(options, pluginContext);

			if (!isEnricher(enricher)) {
				throw new Error(
					`Plugin "${enricherId}" factory did not return a valid Enricher. ` +
						`Ensure the returned object has id, needFacts, provideFacts, and enrich().`,
				);
			}

			this.kernel.registerEnricher(enricher);
		}

		for (const ruleEntry of maatConfig.rules) {
			if (isRuleBundle(ruleEntry) && ruleEntry.enricher) {
				this.kernel.registerEnricher(ruleEntry.enricher);
			}
		}
	}

	private registerInsight(insight: Insight) {
		if (this.insights.some((i) => i.id === insight.id)) {
			throw new Error(`Insight with id "${insight.id}" is already registered`);
		}
		this.insights.push(insight);
	}

	private async configureInsights(maatConfig: MaatConfig) {
		for (const entry of maatConfig.insights ?? []) {
			if (isInsight(entry)) {
				this.registerInsight(entry);
				continue;
			}

			if (!isPluginEntry(entry)) {
				throw new Error('Invalid insight configuration entry. Provide an Insight instance or a plugin identifier.');
			}

			const [insightId, options] = resolveEntry(entry);
			const exported = (await import(this.resolvePlugin(insightId))).default;

			if (!isInsightFactory(exported) && !isInsightSet(exported)) {
				throw new Error(
					`Plugin "${insightId}" default export is not a valid InsightFactory or InsightSet. ` +
						`Use defineInsight() or defineInsightSet() from @maat-tools/contracts to define it.`,
				);
			}
			if (isInsightSet(exported)) {
				for (const factory of exported.factories) {
					this.registerInsight(factory(options));
				}
			}

			if (isInsightFactory(exported)) {
				const insight = exported(options);

				if (!isInsight(insight)) {
					throw new Error(
						`Insight "${insightId}" factory did not return a valid Insight. ` +
							`Ensure the returned object has id, needRules, and analyze().`,
					);
				}

				this.registerInsight(insight);
			}
		}
	}

	private async configureLedger(maatConfig: MaatConfig, pluginContext: PluginContext) {
		if (!maatConfig.ledger) {
			return;
		}

		if (isLedgerStorage(maatConfig.ledger)) {
			this.ledger = new Ledger(maatConfig.ledger);
			await this.ledger.initialize();
			return;
		}

		if (!isPluginEntry(maatConfig.ledger)) {
			throw new Error('Invalid ledger configuration entry. Provide a LedgerStorage instance or a plugin identifier.');
		}

		const [storageId, options] = resolveEntry(maatConfig.ledger);
		const factory = (await import(this.resolvePlugin(storageId))).default;

		if (!isLedgerStorageFactory(factory)) {
			throw new Error(
				`Ledger storage "${storageId}" default export is not a valid LedgerStorageFactory. ` +
					`Use defineLedgerStorage() from @maat-tools/contracts to define it.`,
			);
		}

		const storage = factory(options, pluginContext);

		if (!isLedgerStorage(storage)) {
			throw new Error(
				`Ledger storage "${storageId}" factory did not return a valid LedgerStorage. ` +
					`Ensure the returned object has readAll(), append(), and appendMany().`,
			);
		}

		this.ledger = new Ledger(storage);
		await this.ledger.initialize();
	}
}
