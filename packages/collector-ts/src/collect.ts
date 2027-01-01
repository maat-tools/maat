import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMatch, LocalCache, readFileContent } from '@maat-tools/utils';
import {
	ALGORITHMIC_BINDINGS_CAPABILITY,
	type AlgorithmicBinding,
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
import { Project, type SourceFile } from 'ts-morph';
import ts from 'typescript';
import type { TSCollectedFacts, TSInput } from '.';
import { collectAlgorithmicBindings } from './algorithmic-bindings';
import { collectConstants } from './constants';
import { collectDependsOn, toProjectRelativePath } from './dependencies';
import { collectFunctionSignatures } from './functions';
import { collectPositionalAccesses, collectPositionalSources } from './positional';

const BATCH_SIZE = 10;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const COLLECTOR_PACKAGE_NAME = '@maat-tools/collector-ts';

let cachedDefaultCollectorVersion: string | null = null;

function readCollectorVersionFromPackageJson(pkgPath: string): string | null {
	try {
		const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf-8'));
		if (
			typeof parsed === 'object' &&
			parsed !== null &&
			'name' in parsed &&
			parsed.name === COLLECTOR_PACKAGE_NAME &&
			'version' in parsed &&
			typeof parsed.version === 'string' &&
			parsed.version.length > 0
		) {
			return parsed.version;
		}
		return null;
	} catch {
		return null;
	}
}

export function resolveCollectorVersion(startDir?: string): string {
	if (startDir === undefined && cachedDefaultCollectorVersion !== null) {
		return cachedDefaultCollectorVersion;
	}

	let currentDir = startDir ?? dirname(fileURLToPath(import.meta.url));
	while (true) {
		const pkgPath = join(currentDir, 'package.json');
		if (existsSync(pkgPath)) {
			const version = readCollectorVersionFromPackageJson(pkgPath);
			if (version !== null) {
				if (startDir === undefined) {
					cachedDefaultCollectorVersion = version;
				}
				return version;
			}
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			break;
		}
		currentDir = parentDir;
	}

	throw new Error(`TSCollector: could not resolve version from ${COLLECTOR_PACKAGE_NAME} package.json`);
}

export async function collectASTFacts({
	tsConfigPath,
	config,
	projectRoot,
	requiredFactKeys,
	readCache = true,
	writeCache = true,
}: {
	tsConfigPath: string;
	config: TSInput;
	projectRoot: string;
	requiredFactKeys?: Set<keyof TSCollectedFacts>;
	readCache?: boolean;
	writeCache?: boolean;
}): Promise<{
	algorithmicBindings: AlgorithmicBinding[];
	constants: Constant[];
	dependsOn: DependsOn[];
	functionSignatures: FunctionSignature[];
	positionalSources: PositionalSource[];
	positionalAccesses: PositionalAccess[];
}> {
	const excludePatterns = config.exclude ?? [];
	const algorithmicPatterns = config.algorithmicPatterns ?? [];
	const relativeTsConfigPath = toProjectRelativePath(projectRoot, tsConfigPath);
	const collectorVersion = resolveCollectorVersion();

	const cache = new LocalCache({
		cachePath: `collector-ts/ast-facts/${hashFileContent(relativeTsConfigPath)}`,
		rootDir: projectRoot,
	});

	const availableFacts = new Map<
		string,
		{
			collector: (sourceFile: SourceFile, filepath: string) => unknown[];
			accumulator: unknown[];
			cacheContext?: unknown;
		}
	>([
		[
			DEPENDS_ON_CAPABILITY,
			{
				collector: (sourceFile: SourceFile, filepath: string) =>
					collectDependsOn({ sourceFile, file: filepath, projectRoot }),
				accumulator: [],
			},
		],
		[
			CONSTANTS_CAPABILITY,
			{
				collector: <T>(sourceFile: SourceFile, filepath: string) =>
					collectConstants(sourceFile, filepath) as unknown as T[],
				accumulator: [],
			},
		],
		[
			FUNCTION_SIGNATURES_CAPABILITY,
			{
				collector: <T>(sourceFile: SourceFile, filepath: string) =>
					collectFunctionSignatures(sourceFile, filepath) as unknown as T[],
				accumulator: [],
			},
		],
		[
			POSITIONAL_SOURCES_CAPABILITY,
			{
				collector: <T>(sourceFile: SourceFile, filepath: string) =>
					collectPositionalSources(sourceFile, filepath) as unknown as T[],
				accumulator: [],
			},
		],
		[
			POSITIONAL_ACCESSES_CAPABILITY,
			{
				collector: <T>(sourceFile: SourceFile, filepath: string) =>
					collectPositionalAccesses(sourceFile, filepath, projectRoot) as unknown as T[],
				accumulator: [],
			},
		],
		[
			ALGORITHMIC_BINDINGS_CAPABILITY,
			{
				cacheContext: algorithmicPatterns,
				collector: <T>(sourceFile: SourceFile, filepath: string) =>
					collectAlgorithmicBindings(sourceFile, filepath, algorithmicPatterns) as unknown as T[],
				accumulator: [],
			},
		],
	]);

	const factsToCollect = Array.from(availableFacts.keys()).filter(
		(fact) => !requiredFactKeys || requiredFactKeys.has(fact as keyof TSCollectedFacts),
	);

	const cachedFilesByFactName = readCache
		? await getAllCachedFilesForFacts(cache, factsToCollect)
		: new Map<string, Set<string>>();
	const fileLoadMapping = new Map<string, { factName: string; filenameForCaching: string }[]>();

	for await (const { filepath, fileContent } of getFileContentFromTSConfigInBatch(tsConfigPath, BATCH_SIZE)) {
		const file = toProjectRelativePath(projectRoot, filepath);
		if (isMatch(file, excludePatterns)) {
			continue;
		}

		for (const factName of factsToCollect) {
			const fact = availableFacts.get(factName);
			if (!fact) {
				continue;
			}
			const cacheContext = fact.cacheContext ? JSON.stringify(fact.cacheContext) : undefined;
			const filename = `${hashFileContent(
				calculateCacheKey({
					collectorVersion,
					relativeFilePath: file,
					fileContent,
					relativeTsConfigPath,
					fact: factName,
					cacheContext,
				}),
			)}.json`;

			if (readCache && (cachedFilesByFactName.get(factName)?.has(filename) ?? false)) {
				const cacheEntry = await cache.readCacheEntry<unknown[]>(join(factName, filename), {
					touch: writeCache,
				});
				if (cacheEntry !== null) {
					fact.accumulator.push(...cacheEntry);
					continue;
				}
			}

			const entries = fileLoadMapping.get(filepath) ?? [];
			entries.push({ factName, filenameForCaching: filename });
			fileLoadMapping.set(filepath, entries);
		}
	}

	const project = new Project({ tsConfigFilePath: tsConfigPath, skipAddingFilesFromTsConfig: true });
	for (const [filepath, entries] of fileLoadMapping.entries()) {
		const sourceFile = project.addSourceFileAtPath(filepath);
		if (sourceFile.isInNodeModules() || sourceFile.isFromExternalLibrary()) {
			continue;
		}

		const file = toProjectRelativePath(projectRoot, filepath);

		for (const { factName, filenameForCaching } of entries) {
			const fact = availableFacts.get(factName);
			if (!fact) {
				continue;
			}

			const result = fact.collector(sourceFile, file);
			fact.accumulator.push(...result);

			if (writeCache) {
				await cache.writeCacheEntry(factName, filenameForCaching, result);
			}
		}
	}

	if (writeCache) {
		for (const factName of factsToCollect) {
			await cache.pruneExpiredEntries(factName, {
				maxAgeMs: FOURTEEN_DAYS_MS,
				mode: 'sliding',
			});
		}
	}

	return {
		algorithmicBindings:
			(availableFacts.get(ALGORITHMIC_BINDINGS_CAPABILITY)?.accumulator as AlgorithmicBinding[]) ?? [],
		constants: (availableFacts.get(CONSTANTS_CAPABILITY)?.accumulator as Constant[]) ?? [],
		dependsOn: (availableFacts.get(DEPENDS_ON_CAPABILITY)?.accumulator as DependsOn[]) ?? [],
		functionSignatures: (availableFacts.get(FUNCTION_SIGNATURES_CAPABILITY)?.accumulator as FunctionSignature[]) ?? [],
		positionalAccesses: (availableFacts.get(POSITIONAL_ACCESSES_CAPABILITY)?.accumulator as PositionalAccess[]) ?? [],
		positionalSources: (availableFacts.get(POSITIONAL_SOURCES_CAPABILITY)?.accumulator as PositionalSource[]) ?? [],
	};
}

async function getAllCachedFilesForFacts(cache: LocalCache, facts: string[]): Promise<Map<string, Set<string>>> {
	const cachedFilesByFactName = new Map<string, Set<string>>();
	for (const fact of facts) {
		cachedFilesByFactName.set(fact, new Set(await cache.getFileList(fact)));
	}

	return cachedFilesByFactName;
}

function hashFileContent(content: string): string {
	return createHash('sha256').update(content).digest('hex');
}

async function* getFileContentFromTSConfigInBatch(tsConfigPath: string, batchSize = 10) {
	const configFile = ts.readConfigFile(tsConfigPath, ts.sys.readFile);
	const parsedConfig = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dirname(tsConfigPath));
	const filesFromTsConfig = parsedConfig.fileNames;

	for (let i = 0; i < filesFromTsConfig.length; i += batchSize) {
		const batch = filesFromTsConfig.slice(i, i + batchSize);
		const results = await Promise.all(
			batch.map(async (filepath) => ({
				filepath,
				fileContent: await readFileContent(filepath),
			})),
		);
		yield* results;
	}
}

export function calculateCacheKey({
	collectorVersion,
	relativeFilePath,
	fileContent,
	relativeTsConfigPath,
	fact,
	cacheContext,
}: {
	collectorVersion: string;
	relativeFilePath: string;
	fileContent: string;
	relativeTsConfigPath: string;
	fact: string;
	cacheContext?: string;
}): string {
	const parts = [collectorVersion, relativeFilePath, fileContent, relativeTsConfigPath, fact];
	if (cacheContext !== undefined) {
		parts.push(cacheContext);
	}

	return hashFileContent(parts.join('\0'));
}
