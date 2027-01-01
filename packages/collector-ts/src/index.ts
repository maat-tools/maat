import { dirname, resolve } from 'node:path';
import {
	type Collector,
	defineCollector,
	type FactRegistry,
	type Logger,
	type PluginContext,
} from '@maat-tools/contracts';
import { isMatch, resolveProjectRoot, ThreadRunner } from '@maat-tools/utils';
import {
	ALGORITHMIC_BINDINGS_CAPABILITY,
	type AlgorithmicBinding,
	type AlgorithmicPattern,
	CALL_GRAPH_CAPABILITY,
	type CallGraph,
	CONSTANTS_CAPABILITY,
	type Constant,
	DEPENDS_ON_CAPABILITY,
	type DependsOn,
	FUNCTION_SIGNATURES_CAPABILITY,
	type FunctionSignature,
	POSITIONAL_ACCESSES_CAPABILITY,
	POSITIONAL_SOURCES_CAPABILITY,
	type PositionalAccess,
	type PositionalSource,
} from '@maat-tools/vocabulary';
import { glob } from 'tinyglobby';
import ts from 'typescript';
import { collectCallGraph } from './call-graph';
import { toProjectRelativePath } from './dependencies';

export type TSCollectedFacts = Pick<
	FactRegistry,
	| 'dependsOn'
	| 'constants'
	| 'functionSignatures'
	| 'positionalSources'
	| 'positionalAccesses'
	| 'algorithmicBindings'
	| 'callGraph'
>;

export type TSInput = {
	tsConfigFilePath: string | string[];
	exclude?: string[];
	algorithmicPatterns?: AlgorithmicPattern[];
	callGraph?: {
		maxIndirections?: number;
		timeout?: number;
	};
};

export type TSCollectorOptions = TSInput & {
	logger: Logger;
};

async function expandGlobs(patterns: string[], rootDir: string): Promise<string[]> {
	const results: string[] = [];
	for (const pattern of patterns) {
		if (/[*?{[]/.test(pattern)) {
			const matches = await glob(pattern, { cwd: rootDir, absolute: true });
			results.push(...matches);
		} else {
			results.push(resolve(rootDir, pattern));
		}
	}

	return results;
}

export class TSCollector
	implements
		Collector<
			| 'dependsOn'
			| 'constants'
			| 'functionSignatures'
			| 'positionalSources'
			| 'positionalAccesses'
			| 'algorithmicBindings'
			| 'callGraph'
		>
{
	public readonly id = 'maat-tools/collector-ts' as const;
	public readonly provideFacts = [
		CONSTANTS_CAPABILITY,
		DEPENDS_ON_CAPABILITY,
		FUNCTION_SIGNATURES_CAPABILITY,
		POSITIONAL_SOURCES_CAPABILITY,
		POSITIONAL_ACCESSES_CAPABILITY,
		ALGORITHMIC_BINDINGS_CAPABILITY,
		CALL_GRAPH_CAPABILITY,
	] as const;

	private readonly config: TSInput;
	private readonly logger: Logger;

	public constructor(options: TSCollectorOptions) {
		const { logger, ...config } = options;
		this.config = config;
		this.logger = logger;
	}

	public async collect({
		requiredFactKeys,
	}: {
		requiredFactKeys?: Set<keyof TSCollectedFacts>;
	} = {}): Promise<TSCollectedFacts> {
		const rawPatterns = Array.isArray(this.config.tsConfigFilePath)
			? this.config.tsConfigFilePath
			: [this.config.tsConfigFilePath];
		const projectRoot = resolveProjectRoot();
		const tsConfigPaths = await expandGlobs(rawPatterns, projectRoot);

		const worker = new ThreadRunner('@maat-tools/collector-ts/ast-worker');

		const [callGraph, astFacts] = await Promise.all([
			this.collectCallGraphIfRequired({
				tsConfigPaths,
				projectRoot,
				requiredFactKeys,
			}),
			Promise.all(
				tsConfigPaths.map((tsConfigPath) =>
					worker.run<
						{
							tsConfigPath: string;
							config: TSInput;
							projectRoot: string;
							requiredFactKeys?: Set<keyof TSCollectedFacts>;
						},
						TSCollectedFacts
					>({
						tsConfigPath,
						config: this.config,
						projectRoot,
						requiredFactKeys,
					}),
				),
			),
		]);

		const mergedASTFacts = astFacts.reduce(
			(merged, current) => {
				merged.constants.push(...current.constants);
				merged.dependsOn.push(...current.dependsOn);
				merged.functionSignatures.push(...current.functionSignatures);
				merged.positionalAccesses.push(...current.positionalAccesses);
				merged.positionalSources.push(...current.positionalSources);
				merged.algorithmicBindings.push(...current.algorithmicBindings);

				return merged;
			},
			{
				constants: [] as Constant[],
				dependsOn: [] as DependsOn[],
				functionSignatures: [] as FunctionSignature[],
				positionalAccesses: [] as PositionalAccess[],
				positionalSources: [] as PositionalSource[],
				algorithmicBindings: [] as AlgorithmicBinding[],
			},
		);

		return {
			constants: this.deduplicateFacts<Constant>(
				mergedASTFacts.constants,
				(c) => `${c.file}:${c.location.line}:${c.location.column}:${c.value}`,
			),
			dependsOn: this.deduplicateFacts<DependsOn>(
				mergedASTFacts.dependsOn,
				(d) => `${d.from.path}:${d.from.location.line}:${d.from.location.column}:${d.to.path}:${d.isTypeOnly}`,
			),
			functionSignatures: this.deduplicateFacts<FunctionSignature>(
				mergedASTFacts.functionSignatures,
				(f) => `${f.file}:${f.name}:${f.location.line}:${f.location.column}`,
			),
			positionalAccesses: this.deduplicateFacts<PositionalAccess>(
				mergedASTFacts.positionalAccesses,
				(p) => `${p.file}:${p.name}:${p.accessedIndex}:${p.location.line}:${p.location.column}`,
			),
			positionalSources: this.deduplicateFacts<PositionalSource>(
				mergedASTFacts.positionalSources,
				(p) => `${p.file}:${p.name}:${p.location.line}:${p.location.column}`,
			),
			algorithmicBindings: this.deduplicateFacts<AlgorithmicBinding>(
				mergedASTFacts.algorithmicBindings,
				(a) =>
					`${a.file}:${a.patternId}:${a.role}:${a.functionName}:${a.bindingKey}:${a.location.line}:${a.location.column}`,
			),
			callGraph,
		};
	}

	private deduplicateFacts<T>(facts: T[], uniqueKeyFn: (fact: T) => string): T[] {
		const seen = new Set<string>();
		const deduplicated: T[] = [];

		for (const fact of facts) {
			const uniqueKey = uniqueKeyFn(fact);
			if (!seen.has(uniqueKey)) {
				seen.add(uniqueKey);
				deduplicated.push(fact);
			}
		}

		return deduplicated;
	}

	private async collectCallGraphIfRequired({
		tsConfigPaths,
		projectRoot,
		requiredFactKeys,
	}: {
		tsConfigPaths: string[];
		projectRoot: string;
		requiredFactKeys?: Set<keyof TSCollectedFacts>;
	}): Promise<CallGraph> {
		if (requiredFactKeys && !requiredFactKeys.has(CALL_GRAPH_CAPABILITY)) {
			return { nodes: [], edges: [] };
		}

		const entryFiles = this.getCallGraphEntryFiles({
			tsConfigPaths,
			projectRoot,
			excludePatterns: this.config.exclude ?? [],
		});

		return collectCallGraph(entryFiles, projectRoot, {
			...this.config.callGraph,
			logger: this.logger,
		});
	}

	private getCallGraphEntryFiles({
		tsConfigPaths,
		projectRoot,
		excludePatterns,
	}: {
		tsConfigPaths: string[];
		projectRoot: string;
		excludePatterns: string[];
	}): string[] {
		const uniqueFiles = new Set<string>();
		for (const tsConfigPath of tsConfigPaths) {
			for (const filepath of this.getFilepathsForTSConfig(tsConfigPath)) {
				if (!isMatch(toProjectRelativePath(projectRoot, filepath), excludePatterns)) {
					uniqueFiles.add(filepath);
				}
			}
		}

		return Array.from(uniqueFiles);
	}

	private getFilepathsForTSConfig(tsConfigPath: string): string[] {
		const configFile = ts.readConfigFile(tsConfigPath, ts.sys.readFile);
		const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dirname(tsConfigPath));

		return parsed.fileNames.filter((file) => !file.includes('node_modules') && !file.includes('dist'));
	}
}

declare module '@maat-tools/contracts' {
	interface CollectorRegistry {
		'@maat-tools/collector-ts': TSInput;
	}
}

export default defineCollector(
	(config: TSInput, context: PluginContext) => new TSCollector({ ...config, logger: context.logger }),
);
