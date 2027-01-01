import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import {
	ALGORITHMIC_BINDINGS_CAPABILITY,
	type AlgorithmicPattern,
	CONSTANTS_CAPABILITY,
	DEPENDS_ON_CAPABILITY,
	FUNCTION_SIGNATURES_CAPABILITY,
	POSITIONAL_ACCESSES_CAPABILITY,
	POSITIONAL_SOURCES_CAPABILITY,
} from '@maat-tools/vocabulary';
import { calculateCacheKey, collectASTFacts, resolveCollectorVersion } from './collect';
import type { TSCollectedFacts, TSInput } from './index';

const DAY_MS = 24 * 60 * 60 * 1000;

const NODE_MODULES_TSCONFIG = resolve(
	import.meta.dir,
	'../../../tests/fixtures/project-with-node-modules/tsconfig.json',
);

const tmpDirs: string[] = [];

function cacheRootFor(projectRoot: string): string {
	return join(projectRoot, '.maat', 'cache', 'collector-ts');
}

function listCacheFiles(projectRoot: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		if (!existsSync(dir)) {
			return;
		}
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.name.endsWith('.json')) {
				out.push(full);
			}
		}
	};
	walk(cacheRootFor(projectRoot));
	return out;
}

function writeEnvelope(filePath: string, payload: { createdAt: number; lastAccessedAt: number; data: unknown }): void {
	writeFileSync(filePath, JSON.stringify(payload));
}

function readEnvelope(filePath: string): { createdAt: number; lastAccessedAt: number; data: unknown } {
	return JSON.parse(readFileSync(filePath, 'utf-8')) as {
		createdAt: number;
		lastAccessedAt: number;
		data: unknown;
	};
}

function tamperAllCacheEntries(projectRoot: string, data: unknown = []): void {
	const now = Date.now();
	for (const cacheFile of listCacheFiles(projectRoot)) {
		writeEnvelope(cacheFile, { createdAt: now, lastAccessedAt: now, data });
	}
}

function makeProject(files: Record<string, string>): { dir: string; tsConfigPath: string } {
	const dir = mkdtempSync(join(tmpdir(), 'maat-collect-'));
	tmpDirs.push(dir);
	mkdirSync(join(dir, 'src'), { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(dir, 'src', name), content);
	}
	const tsConfigPath = join(dir, 'tsconfig.json');
	writeFileSync(
		tsConfigPath,
		JSON.stringify({
			compilerOptions: {
				target: 'ESNext',
				module: 'ESNext',
				moduleResolution: 'node',
				skipLibCheck: true,
				noEmit: true,
			},
			include: ['src/**/*.ts'],
		}),
	);
	return { dir, tsConfigPath };
}

function run(
	tsConfigPath: string,
	options: {
		projectRoot?: string;
		requiredFactKeys?: Set<keyof TSCollectedFacts>;
		config?: Partial<TSInput>;
		readCache?: boolean;
		writeCache?: boolean;
	} = {},
) {
	return collectASTFacts({
		tsConfigPath,
		config: { tsConfigFilePath: tsConfigPath, ...(options.config ?? {}) },
		projectRoot: options.projectRoot ?? resolve(tsConfigPath, '..'),
		requiredFactKeys: options.requiredFactKeys,
		readCache: options.readCache,
		writeCache: options.writeCache,
	});
}

function requiredKeys(...keys: (keyof TSCollectedFacts)[]): Set<keyof TSCollectedFacts> {
	return new Set(keys);
}

function sortedJson(values: unknown[]): string[] {
	return values.map((v) => JSON.stringify(v)).sort();
}

const FILE_WITH_CONSTANTS = "export const GREETING = 'hello world';\nexport const COUNT = 42;\n";
const FILE_WITH_IMPORT = "import { readFileSync } from 'node:fs';\nexport const reader = readFileSync;\n";
const FILE_WITHOUT_FACTS = 'export type Empty = { flag: boolean };\n';

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe('collectASTFacts() — collection & routing', () => {
	test('collects constants from a source file', async () => {
		const { tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });

		const { constants } = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		expect(constants.map((c) => c.value)).toEqual(expect.arrayContaining(['hello world', '42']));
	});

	test('collects dependsOn from imports', async () => {
		const { tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_IMPORT });

		const { dependsOn } = await run(tsConfigPath, { requiredFactKeys: requiredKeys(DEPENDS_ON_CAPABILITY) });

		expect(dependsOn.length).toBeGreaterThan(0);
		expect(dependsOn.some((d) => d.to.path === 'node:fs')).toBe(true);
	});

	test('collects every capability when requiredFactKeys is omitted', async () => {
		const { tsConfigPath } = makeProject({ 'a.ts': `${FILE_WITH_CONSTANTS}${FILE_WITH_IMPORT}` });

		const facts = await run(tsConfigPath);

		expect(facts.constants.length).toBeGreaterThan(0);
		expect(facts.dependsOn.length).toBeGreaterThan(0);
		for (const key of [
			ALGORITHMIC_BINDINGS_CAPABILITY,
			CONSTANTS_CAPABILITY,
			DEPENDS_ON_CAPABILITY,
			FUNCTION_SIGNATURES_CAPABILITY,
			POSITIONAL_ACCESSES_CAPABILITY,
			POSITIONAL_SOURCES_CAPABILITY,
		] as const) {
			expect(Array.isArray(facts[key])).toBe(true);
		}
	});

	test('requiredFactKeys restricts collection to the requested capabilities', async () => {
		const { tsConfigPath } = makeProject({ 'a.ts': `${FILE_WITH_CONSTANTS}${FILE_WITH_IMPORT}` });

		const facts = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		expect(facts.constants.length).toBeGreaterThan(0);
		expect(facts.dependsOn).toHaveLength(0);
		expect(facts.functionSignatures).toHaveLength(0);
	});

	test('aggregates facts across multiple files', async () => {
		const single = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });
		const singleFacts = await run(single.tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		const double = makeProject({ 'a.ts': FILE_WITH_CONSTANTS, 'b.ts': FILE_WITH_CONSTANTS });
		const doubleFacts = await run(double.tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		expect(doubleFacts.constants.length).toBe(singleFacts.constants.length * 2);
	});

	test('returns empty arrays for a project with no matching facts', async () => {
		const { tsConfigPath } = makeProject({ 'a.ts': FILE_WITHOUT_FACTS });

		const facts = await run(tsConfigPath);

		expect(facts.constants).toHaveLength(0);
		expect(facts.dependsOn).toHaveLength(0);
		expect(facts.functionSignatures).toHaveLength(0);
		expect(facts.positionalSources).toHaveLength(0);
		expect(facts.positionalAccesses).toHaveLength(0);
		expect(facts.algorithmicBindings).toHaveLength(0);
	});

	test('collects from more files than the batch size', async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 25; i++) {
			files[`f${i}.ts`] = `export const V${i} = 'value-${i}';\n`;
		}
		const { tsConfigPath } = makeProject(files);

		const { constants } = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		const values = constants.map((c) => c.value);
		for (let i = 0; i < 25; i++) {
			expect(values).toContain(`value-${i}`);
		}
	});
});

describe('collectASTFacts() — exclude patterns', () => {
	test('excluded files contribute no facts', async () => {
		const { tsConfigPath } = makeProject({
			'keep.ts': "export const KEPT = 'KEEP_MARKER';\n",
			'skip.test.ts': "export const SKIPPED = 'EXCLUDE_MARKER';\n",
		});

		const { constants } = await run(tsConfigPath, {
			requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY),
			config: { exclude: ['**/*.test.ts'] },
		});

		const values = constants.map((c) => c.value);
		expect(values).toContain('KEEP_MARKER');
		expect(values).not.toContain('EXCLUDE_MARKER');
	});

	test('collects from a file that does not match the exclude pattern', async () => {
		const { tsConfigPath } = makeProject({ 'keep.ts': "export const KEPT = 'KEEP_MARKER';\n" });

		const { constants } = await run(tsConfigPath, {
			requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY),
			config: { exclude: ['**/*.spec.ts'] },
		});

		expect(constants.map((c) => c.value)).toContain('KEEP_MARKER');
	});
});

describe('collectASTFacts() — node_modules / external library files', () => {
	test('skips source files located in node_modules even when included by tsconfig', async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), 'maat-collect-nm-'));
		tmpDirs.push(tempRoot);
		const { constants } = await run(NODE_MODULES_TSCONFIG, { projectRoot: tempRoot });
		const values = constants.map((c) => c.value);

		expect(values).toContain('app');
		expect(values).not.toContain('lib');
	});

	test('does not report paths inside node_modules', async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), 'maat-collect-nm-'));
		tmpDirs.push(tempRoot);
		const { constants } = await run(NODE_MODULES_TSCONFIG, { projectRoot: tempRoot });

		expect(constants.some((c) => c.location.file.includes('node_modules'))).toBe(false);
	});
});

describe('collectASTFacts() — cache population', () => {
	test('writes cache entries under projectRoot on the first run', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });
		expect(listCacheFiles(dir)).toHaveLength(0);

		await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		expect(listCacheFiles(dir).length).toBeGreaterThan(0);
	});

	test('only creates cache for the requested capabilities', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': `${FILE_WITH_CONSTANTS}${FILE_WITH_IMPORT}` });

		await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		const cacheFiles = listCacheFiles(dir);
		expect(cacheFiles.length).toBeGreaterThan(0);
		expect(cacheFiles.some((p) => p.includes(`${sep}${CONSTANTS_CAPABILITY}${sep}`))).toBe(true);
		expect(cacheFiles.some((p) => p.includes(`${sep}${DEPENDS_ON_CAPABILITY}${sep}`))).toBe(false);
	});

	test('caches empty results so a file with no facts is still recorded', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': FILE_WITHOUT_FACTS });

		const facts = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		expect(facts.constants).toHaveLength(0);
		expect(listCacheFiles(dir).length).toBeGreaterThan(0);
	});
});

describe('collectASTFacts() — cache key includes relative path and package version', () => {
	test('identical files at different relative paths get distinct cache entries and keep real paths', async () => {
		const { dir, tsConfigPath } = makeProject({
			'a.ts': FILE_WITH_CONSTANTS,
			'b.ts': FILE_WITH_CONSTANTS,
		});

		const facts = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		expect(listCacheFiles(dir)).toHaveLength(2);
		const files = new Set(facts.constants.map((c) => c.location.file));
		expect(files).toEqual(new Set(['src/a.ts', 'src/b.ts']));
	});

	test('resolves package version from package.json and includes it in the cache key', () => {
		const fakePkgDir = mkdtempSync(join(tmpdir(), 'maat-collector-pkg-'));
		tmpDirs.push(fakePkgDir);
		const nestedSrc = join(fakePkgDir, 'dist', 'workers');
		mkdirSync(nestedSrc, { recursive: true });
		writeFileSync(
			join(fakePkgDir, 'package.json'),
			JSON.stringify({ name: '@maat-tools/collector-ts', version: '0.5.0' }),
		);

		const v1 = resolveCollectorVersion(nestedSrc);
		expect(v1).toBe('0.5.0');

		writeFileSync(
			join(fakePkgDir, 'package.json'),
			JSON.stringify({ name: '@maat-tools/collector-ts', version: '0.6.0' }),
		);
		const v2 = resolveCollectorVersion(nestedSrc);
		expect(v2).toBe('0.6.0');

		const keyV1 = calculateCacheKey({
			collectorVersion: v1,
			relativeFilePath: 'src/a.ts',
			fileContent: FILE_WITH_CONSTANTS,
			relativeTsConfigPath: 'tsconfig.json',
			fact: CONSTANTS_CAPABILITY,
		});
		const keyV2 = calculateCacheKey({
			collectorVersion: v2,
			relativeFilePath: 'src/a.ts',
			fileContent: FILE_WITH_CONSTANTS,
			relativeTsConfigPath: 'tsconfig.json',
			fact: CONSTANTS_CAPABILITY,
		});
		const keyPathB = calculateCacheKey({
			collectorVersion: v1,
			relativeFilePath: 'src/b.ts',
			fileContent: FILE_WITH_CONSTANTS,
			relativeTsConfigPath: 'tsconfig.json',
			fact: CONSTANTS_CAPABILITY,
		});

		expect(keyV1).not.toBe(keyV2);
		expect(keyV1).not.toBe(keyPathB);
	});
});

describe('collectASTFacts() — cache reuse & invalidation', () => {
	test('a second run with no changes returns the same facts', async () => {
		const { tsConfigPath } = makeProject({ 'a.ts': `${FILE_WITH_CONSTANTS}${FILE_WITH_IMPORT}` });

		const first = await run(tsConfigPath);
		const second = await run(tsConfigPath);

		expect(sortedJson(second.constants)).toEqual(sortedJson(first.constants));
		expect(sortedJson(second.dependsOn)).toEqual(sortedJson(first.dependsOn));
	});

	test('is served from cache rather than re-derived when the cache is present', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });

		const first = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });
		expect(first.constants.length).toBeGreaterThan(0);

		tamperAllCacheEntries(dir, []);

		const second = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });
		expect(second.constants).toHaveLength(0);
	});

	test('legacy non-envelope cache entries self-heal by recomputing facts', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });

		await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });
		for (const cacheFile of listCacheFiles(dir)) {
			writeFileSync(cacheFile, JSON.stringify([]));
		}

		const second = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });
		expect(second.constants.map((c) => c.value)).toEqual(expect.arrayContaining(['hello world', '42']));
	});

	test('serves an already-cached fact from cache while collecting a newly-required one', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': `${FILE_WITH_CONSTANTS}${FILE_WITH_IMPORT}` });

		await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });
		tamperAllCacheEntries(dir, []);

		const facts = await run(tsConfigPath, {
			requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY, DEPENDS_ON_CAPABILITY),
		});

		expect(facts.constants).toHaveLength(0);
		expect(facts.dependsOn.length).toBeGreaterThan(0);
	});

	test('recomputes only the changed file and serves the rest from cache', async () => {
		const { dir, tsConfigPath } = makeProject({
			'a.ts': "export const A = 'A1';\n",
			'b.ts': "export const B = 'B1';\n",
		});

		await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		writeFileSync(join(dir, 'src', 'a.ts'), "export const A = 'A2';\n");
		tamperAllCacheEntries(dir, []);

		const { constants } = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });
		const values = constants.map((c) => c.value);
		expect(values).toContain('A2');
		expect(values).not.toContain('B1');
	});

	test('recollects when a file content changes', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': "export const VALUE = 'V1';\n" });

		const first = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });
		expect(first.constants.map((c) => c.value)).toContain('V1');

		writeFileSync(join(dir, 'src', 'a.ts'), "export const VALUE = 'V2';\n");

		const second = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });
		const values = second.constants.map((c) => c.value);
		expect(values).toContain('V2');
		expect(values).not.toContain('V1');
	});

	test('cacheContext (algorithmicPatterns) is part of the cache key', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });

		const patternsA: AlgorithmicPattern[] = [
			{ id: 'a', roles: ['r'], matchers: [{ role: 'r', functionPattern: 'foo', literalArgIndex: 0 }] },
		];
		const patternsB: AlgorithmicPattern[] = [
			{ id: 'b', roles: ['r'], matchers: [{ role: 'r', functionPattern: 'bar', literalArgIndex: 0 }] },
		];

		await run(tsConfigPath, {
			requiredFactKeys: requiredKeys(ALGORITHMIC_BINDINGS_CAPABILITY),
			config: { algorithmicPatterns: patternsA },
		});
		const namesA = listCacheFiles(dir)
			.map((p) => p.split(sep).pop())
			.sort();

		await run(tsConfigPath, {
			requiredFactKeys: requiredKeys(ALGORITHMIC_BINDINGS_CAPABILITY),
			config: { algorithmicPatterns: patternsB },
		});
		const namesB = listCacheFiles(dir)
			.map((p) => p.split(sep).pop())
			.sort();

		expect(namesB.filter((name) => !namesA.includes(name))).toHaveLength(1);
	});
});

describe('collectASTFacts() — readCache and writeCache flags', () => {
	test('readCache: false and writeCache: false recomputes without writing, touching, or pruning', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });
		await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		const [entryFile] = listCacheFiles(dir);
		if (!entryFile) {
			throw new Error('expected cache entry');
		}
		const oldTimestamp = Date.now() - 10 * DAY_MS;
		writeEnvelope(entryFile, { createdAt: oldTimestamp, lastAccessedAt: oldTimestamp, data: [] });
		const expiredFile = join(entryFile, '..', 'expired.json');
		writeEnvelope(expiredFile, {
			createdAt: Date.now() - 20 * DAY_MS,
			lastAccessedAt: Date.now() - 15 * DAY_MS,
			data: [],
		});

		const facts = await run(tsConfigPath, {
			requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY),
			readCache: false,
			writeCache: false,
		});

		expect(facts.constants.map((c) => c.value)).toEqual(expect.arrayContaining(['hello world', '42']));
		expect(readEnvelope(entryFile)).toEqual({ createdAt: oldTimestamp, lastAccessedAt: oldTimestamp, data: [] });
		expect(existsSync(expiredFile)).toBe(true);
	});

	test('readCache: true and writeCache: false reads cache without touching or pruning', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });
		await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		const [entryFile] = listCacheFiles(dir);
		if (!entryFile) {
			throw new Error('expected cache entry');
		}
		const oldTimestamp = Date.now() - 10 * DAY_MS;
		writeEnvelope(entryFile, { createdAt: oldTimestamp, lastAccessedAt: oldTimestamp, data: [] });
		const expiredFile = join(entryFile, '..', 'expired.json');
		writeEnvelope(expiredFile, {
			createdAt: Date.now() - 20 * DAY_MS,
			lastAccessedAt: Date.now() - 15 * DAY_MS,
			data: [],
		});

		const facts = await run(tsConfigPath, {
			requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY),
			readCache: true,
			writeCache: false,
		});

		expect(facts.constants).toHaveLength(0);
		expect(readEnvelope(entryFile).lastAccessedAt).toBe(oldTimestamp);
		expect(existsSync(expiredFile)).toBe(true);
	});

	test('readCache: false and writeCache: true recomputes, overwrites entry, and prunes expired entries', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });
		await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		const [entryFile] = listCacheFiles(dir);
		if (!entryFile) {
			throw new Error('expected cache entry');
		}
		writeEnvelope(entryFile, { createdAt: Date.now(), lastAccessedAt: Date.now(), data: [] });
		const expiredFile = join(entryFile, '..', 'expired.json');
		writeEnvelope(expiredFile, {
			createdAt: Date.now() - 20 * DAY_MS,
			lastAccessedAt: Date.now() - 15 * DAY_MS,
			data: [],
		});

		const facts = await run(tsConfigPath, {
			requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY),
			readCache: false,
			writeCache: true,
		});

		expect(facts.constants.map((c) => c.value)).toEqual(expect.arrayContaining(['hello world', '42']));
		expect(Array.isArray(readEnvelope(entryFile).data)).toBe(true);
		expect((readEnvelope(entryFile).data as unknown[]).length).toBeGreaterThan(0);
		expect(existsSync(expiredFile)).toBe(false);
	});

	test('readCache: true and writeCache: false does not write cache for newly added file', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });
		const facts = await run(tsConfigPath, {
			requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY),
			readCache: true,
			writeCache: false,
		});

		expect(facts.constants.map((c) => c.value)).toEqual(expect.arrayContaining(['hello world', '42']));
		expect(listCacheFiles(dir)).toHaveLength(0);
	});
});

describe('collectASTFacts() — 14-day sliding TTL pruning', () => {
	test('deletes only entries older than 14 days, preserves 5-day unvisited, and refreshes 10-day hit', async () => {
		const { dir, tsConfigPath } = makeProject({ 'a.ts': FILE_WITH_CONSTANTS });

		await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });

		const [hitFile] = listCacheFiles(dir);
		if (!hitFile) {
			throw new Error('expected at least one cache entry after a run');
		}
		const now = Date.now();
		const tenDaysAgo = now - 10 * DAY_MS;
		const fiveDaysAgo = now - 5 * DAY_MS;
		const fifteenDaysAgo = now - 15 * DAY_MS;

		const hitOriginal = readEnvelope(hitFile);
		writeEnvelope(hitFile, {
			createdAt: tenDaysAgo,
			lastAccessedAt: tenDaysAgo,
			data: hitOriginal.data,
		});

		const recentUnvisited = join(hitFile, '..', 'branch-recent.json');
		writeEnvelope(recentUnvisited, {
			createdAt: fiveDaysAgo,
			lastAccessedAt: fiveDaysAgo,
			data: [{ branch: true }],
		});

		const expiredEntry = join(hitFile, '..', 'branch-expired.json');
		writeEnvelope(expiredEntry, {
			createdAt: fifteenDaysAgo,
			lastAccessedAt: fifteenDaysAgo,
			data: [{ stale: true }],
		});

		await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY), writeCache: true });

		expect(existsSync(expiredEntry)).toBe(false);
		expect(existsSync(recentUnvisited)).toBe(true);
		const refreshed = readEnvelope(hitFile);
		expect(refreshed.createdAt).toBe(tenDaysAgo);
		expect(refreshed.lastAccessedAt).toBeGreaterThan(tenDaysAgo);
	});

	test('removing a source file drops its facts while keeping its non-expired cache entry', async () => {
		const { dir, tsConfigPath } = makeProject({
			'a.ts': "export const KEEP = 'A_VALUE';\n",
			'b.ts': "export const GONE = 'B_VALUE';\n",
		});

		const first = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });
		expect(first.constants.map((c) => c.value)).toContain('B_VALUE');
		const cacheCountBefore = listCacheFiles(dir).length;

		rmSync(join(dir, 'src', 'b.ts'));

		const second = await run(tsConfigPath, { requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY) });
		const values = second.constants.map((c) => c.value);
		expect(values).toContain('A_VALUE');
		expect(values).not.toContain('B_VALUE');
		expect(listCacheFiles(dir).length).toBe(cacheCountBefore);
	});
});

describe('collectASTFacts() — per-tsconfig cache isolation', () => {
	test('the same file under two tsconfigs inside one projectRoot is cached independently', async () => {
		const rootDir = mkdtempSync(join(tmpdir(), 'maat-collect-multi-'));
		tmpDirs.push(rootDir);
		const shared = "export const SHARED = 'shared-value';\n";
		for (const pkg of ['pkg-a', 'pkg-b']) {
			mkdirSync(join(rootDir, pkg, 'src'), { recursive: true });
			writeFileSync(join(rootDir, pkg, 'src', 'a.ts'), shared);
			writeFileSync(
				join(rootDir, pkg, 'tsconfig.json'),
				JSON.stringify({
					compilerOptions: { target: 'ESNext', module: 'ESNext', moduleResolution: 'node', skipLibCheck: true },
					include: ['src/**/*.ts'],
				}),
			);
		}

		await run(join(rootDir, 'pkg-a', 'tsconfig.json'), {
			projectRoot: rootDir,
			requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY),
		});
		const afterA = listCacheFiles(rootDir).length;

		await run(join(rootDir, 'pkg-b', 'tsconfig.json'), {
			projectRoot: rootDir,
			requiredFactKeys: requiredKeys(CONSTANTS_CAPABILITY),
		});
		const afterB = listCacheFiles(rootDir).length;

		expect(afterB).toBeGreaterThan(afterA);
	});
});

describe('collectASTFacts() — path alias resolution with skipAddingFilesFromTsConfig', () => {
	test('resolves tsconfig paths aliases to internal project-relative paths on disk', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'maat-collect-alias-'));
		tmpDirs.push(dir);
		mkdirSync(join(dir, 'src', 'infra'), { recursive: true });
		writeFileSync(join(dir, 'src', 'infra', 'db.ts'), 'export const db = 1;\n');
		writeFileSync(join(dir, 'src', 'index.ts'), "import { db } from '@/infra/db';\nexport const app = db;\n");
		const tsConfigPath = join(dir, 'tsconfig.json');
		writeFileSync(
			tsConfigPath,
			JSON.stringify({
				compilerOptions: {
					target: 'ESNext',
					module: 'ESNext',
					moduleResolution: 'bundler',
					baseUrl: '.',
					paths: { '@/*': ['src/*'] },
				},
				include: ['src/**/*.ts'],
			}),
		);

		const { dependsOn } = await run(tsConfigPath, {
			projectRoot: dir,
			requiredFactKeys: requiredKeys(DEPENDS_ON_CAPABILITY),
		});
		const aliasDep = dependsOn.find((d) => d.from.path === 'src/index.ts');
		expect(aliasDep?.to.isExternal).toBe(false);
		expect(aliasDep?.to.path).toBe('src/infra/db.ts');
	});
});
