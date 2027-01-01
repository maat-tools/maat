import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { LOGGER_BRAND, type Logger } from '@maat-tools/contracts';
import { ThreadRunner } from '@maat-tools/utils';
import {
	ALGORITHMIC_BINDINGS_CAPABILITY,
	CALL_GRAPH_CAPABILITY,
	CONSTANTS_CAPABILITY,
	DEPENDS_ON_CAPABILITY,
	FUNCTION_SIGNATURES_CAPABILITY,
	POSITIONAL_ACCESSES_CAPABILITY,
	POSITIONAL_SOURCES_CAPABILITY,
} from '@maat-tools/vocabulary';
import type { TSCollectedFacts } from './index';
import { TSCollector } from './index';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

function makeTestLogger(): Logger & { readonly warnings: string[] } {
	const warnings: string[] = [];
	return {
		[LOGGER_BRAND]: true,
		warnings,
		warn(message: string) {
			warnings.push(message);
		},
	};
}

const FIXTURE_TSCONFIG = resolve(import.meta.dir, '../../../tests/fixtures/sample-project/tsconfig.json');

let sharedFacts: TSCollectedFacts;
beforeAll(async () => {
	const collector = new TSCollector({
		tsConfigFilePath: FIXTURE_TSCONFIG,
		rootDir: REPO_ROOT,
		logger: makeTestLogger(),
	});
	sharedFacts = await collector.collect();
});

describe('TSCollector', () => {
	test('advertises all supported facts', () => {
		const collector = new TSCollector({
			tsConfigFilePath: FIXTURE_TSCONFIG,
			rootDir: REPO_ROOT,
			logger: makeTestLogger(),
		});
		expect(collector.provideFacts).toEqual([
			CONSTANTS_CAPABILITY,
			DEPENDS_ON_CAPABILITY,
			FUNCTION_SIGNATURES_CAPABILITY,
			POSITIONAL_SOURCES_CAPABILITY,
			POSITIONAL_ACCESSES_CAPABILITY,
			ALGORITHMIC_BINDINGS_CAPABILITY,
			CALL_GRAPH_CAPABILITY,
		]);
	});

	test('collect() returns every supported fact category', () => {
		expect(sharedFacts.dependsOn).toBeDefined();
		expect(sharedFacts.constants).toBeDefined();
		expect(sharedFacts.functionSignatures).toBeDefined();
		expect(sharedFacts.positionalSources).toBeDefined();
		expect(sharedFacts.positionalAccesses).toBeDefined();
		expect(sharedFacts.algorithmicBindings).toBeDefined();
		expect(sharedFacts.callGraph).toBeDefined();
	});

	test('collect() emits findings from the fixture project', () => {
		const { dependsOn, constants, functionSignatures, positionalSources, positionalAccesses } = sharedFacts;
		expect(dependsOn.length).toBeGreaterThan(0);
		expect(constants.length).toBeGreaterThan(0);
		expect(functionSignatures.length).toBeGreaterThan(0);
		expect(positionalSources.length).toBeGreaterThan(0);
		expect(positionalAccesses.length).toBeGreaterThan(0);
	});

	test('emitted file paths are relative to process.cwd()', () => {
		const { constants, dependsOn, functionSignatures, positionalSources, positionalAccesses } = sharedFacts;
		const files = [
			...dependsOn.map((dep) => dep.from.path),
			...constants.map((constant) => constant.location.file),
			...functionSignatures.map((fn) => fn.file),
			...positionalSources.map((source) => source.file),
			...positionalAccesses.map((access) => access.file),
		];

		expect(files).toContain(
			relative(process.cwd(), resolve(import.meta.dir, '../../../tests/fixtures/sample-project/src/index.ts')).replace(
				/\\/g,
				'/',
			),
		);
		for (const file of files) {
			expect(isAbsolute(file)).toBe(false);
			expect(file).not.toContain('\\');
		}
	});

	test('captures dependsOn from index.ts → user (resolved path)', () => {
		const found = sharedFacts.dependsOn.find(
			(dep) => dep.from.path.endsWith('index.ts') && dep.to.path.match(/\/user(\.ts)?$/),
		);
		expect(found).toBeDefined();
	});

	test('captures dependsOn from permissions.ts → user (resolved path)', () => {
		const found = sharedFacts.dependsOn.find(
			(dep) => dep.from.path.endsWith('permissions.ts') && dep.to.path.match(/\/user(\.ts)?$/),
		);
		expect(found).toBeDefined();
	});

	test('from.package is null or defined when package.json is found', () => {
		for (const dep of sharedFacts.dependsOn) {
			expect(dep.from.package === undefined || typeof dep.from.package.name === 'string').toBe(true);
		}
	});

	test('still emits constants alongside dependsOn', () => {
		expect(sharedFacts.constants.length).toBeGreaterThan(0);
	});
});

const MULTI_PROJECT_ROOT = resolve(import.meta.dir, '../../../tests/fixtures/multi-project');
const MULTI_PKG_A_TSCONFIG = resolve(MULTI_PROJECT_ROOT, 'pkg-a/tsconfig.json');
const MULTI_PKG_B_TSCONFIG = resolve(MULTI_PROJECT_ROOT, 'pkg-b/tsconfig.json');

describe('TSCollector — array of tsConfigFilePath', () => {
	let multiProjectFacts: TSCollectedFacts;
	beforeAll(async () => {
		const collector = new TSCollector({
			tsConfigFilePath: [MULTI_PKG_A_TSCONFIG, MULTI_PKG_B_TSCONFIG],
			rootDir: REPO_ROOT,
			logger: makeTestLogger(),
		});
		multiProjectFacts = await collector.collect();
	});

	test('collects constants from both packages', () => {
		const values = multiProjectFacts.constants.map((c) => c.value);
		expect(values).toContain('admin');
		expect(values).toContain('active');
	});

	test('deduplicates files included in multiple tsconfigs', () => {
		const pkgBConstants = multiProjectFacts.constants.filter((c) => c.location.file.includes('pkg-b'));
		const activeOccurrences = pkgBConstants.filter((c) => c.value === 'active');
		expect(activeOccurrences).toHaveLength(1);
	});

	test('paths from all tsconfigs are relative to process.cwd()', () => {
		const files = multiProjectFacts.constants.map((c) => c.location.file);
		expect(files).toContain(
			relative(process.cwd(), resolve(MULTI_PROJECT_ROOT, 'pkg-a/src/index.ts')).replace(/\\/g, '/'),
		);
		expect(files).toContain(
			relative(process.cwd(), resolve(MULTI_PROJECT_ROOT, 'pkg-b/src/index.ts')).replace(/\\/g, '/'),
		);
		for (const file of files) {
			expect(isAbsolute(file)).toBe(false);
		}
	});
});

describe('TSCollector — glob in tsConfigFilePath', () => {
	let globFacts: TSCollectedFacts;
	beforeAll(async () => {
		const collector = new TSCollector({
			tsConfigFilePath: `${MULTI_PROJECT_ROOT}/*/tsconfig.json`,
			rootDir: REPO_ROOT,
			logger: makeTestLogger(),
		});
		globFacts = await collector.collect();
	});

	test('glob expands to all matching tsconfigs', () => {
		const values = globFacts.constants.map((c) => c.value);
		expect(values).toContain('admin');
		expect(values).toContain('active');
	});

	test('glob result paths are relative to process.cwd()', () => {
		const files = globFacts.constants.map((c) => c.location.file);
		expect(files).toContain(
			relative(process.cwd(), resolve(MULTI_PROJECT_ROOT, 'pkg-a/src/index.ts')).replace(/\\/g, '/'),
		);
		expect(files).toContain(
			relative(process.cwd(), resolve(MULTI_PROJECT_ROOT, 'pkg-b/src/index.ts')).replace(/\\/g, '/'),
		);
	});

	test('glob deduplicates overlapping files', () => {
		const activeOccurrences = globFacts.constants.filter((c) => c.value === 'active');
		expect(activeOccurrences).toHaveLength(1);
	});
});

const CROSS_PACKAGE_TSCONFIG = resolve(import.meta.dir, '../../../tests/fixtures/cross-package/pkg-a/tsconfig.json');

describe('TSCollector.collect() — cross-package specifier normalization', () => {
	let crossPackageFacts: TSCollectedFacts;
	beforeAll(async () => {
		const collector = new TSCollector({
			tsConfigFilePath: CROSS_PACKAGE_TSCONFIG,
			rootDir: REPO_ROOT,
			logger: makeTestLogger(),
		});
		crossPackageFacts = await collector.collect();
	});

	test('same-package relative import is stored as resolved path', () => {
		const found = crossPackageFacts.dependsOn.find(
			(dep) => dep.from.package?.name === '@fixture/pkg-a' && dep.to.path.match(/\/helper(\.ts)?$/),
		);
		expect(found).toBeDefined();
	});

	test('cross-package relative import is stored as resolved file path (no original ../ specifier)', () => {
		const raw = crossPackageFacts.dependsOn.find(
			(dep) => dep.from.package?.name === '@fixture/pkg-a' && dep.to.path.startsWith('../'),
		);
		expect(raw).toBeUndefined();

		const resolved = crossPackageFacts.dependsOn.find(
			(dep) => dep.from.package?.name === '@fixture/pkg-a' && dep.to.path.includes('pkg-b'),
		);
		expect(resolved).toBeDefined();
	});

	test('cross-package dep carries correct source file and location', () => {
		const dep = crossPackageFacts.dependsOn.find(
			(d) => d.from.package?.name === '@fixture/pkg-a' && d.to.path.includes('pkg-b'),
		);
		expect(dep?.from.path).toBe(
			relative(
				process.cwd(),
				resolve(import.meta.dir, '../../../tests/fixtures/cross-package/pkg-a/src/index.ts'),
			).replace(/\\/g, '/'),
		);
		expect(dep?.from.location.line).toBeGreaterThan(0);
	});

	test('pkg-b own files are not affected', () => {
		const pkgBDeps = crossPackageFacts.dependsOn.filter((dep) => dep.from.package?.name === '@fixture/pkg-b');
		expect(pkgBDeps).toHaveLength(0);
	});
});

describe('TSCollector.collect() — algorithmicBindings fact', () => {
	test('provides algorithmicBindings in provideFacts', () => {
		const collector = new TSCollector({
			tsConfigFilePath: FIXTURE_TSCONFIG,
			rootDir: REPO_ROOT,
			logger: makeTestLogger(),
		});
		expect(collector.provideFacts).toContain(ALGORITHMIC_BINDINGS_CAPABILITY);
	});

	test('emits no bindings when no patterns configured', () => {
		expect(sharedFacts.algorithmicBindings).toHaveLength(0);
	});

	describe('emits bindings for matching call expressions', () => {
		let packUnpackFacts: TSCollectedFacts;
		beforeAll(async () => {
			const collector = new TSCollector({
				tsConfigFilePath: FIXTURE_TSCONFIG,
				rootDir: REPO_ROOT,
				logger: makeTestLogger(),
				algorithmicPatterns: [
					{
						id: 'pack-unpack',
						roles: ['packer', 'unpacker'],
						matchers: [
							{ role: 'packer', functionPattern: '\\.join$', literalArgIndex: 0 },
							{ role: 'unpacker', functionPattern: '\\.split$', literalArgIndex: 0 },
						],
					},
				],
			});
			packUnpackFacts = await collector.collect();
		});

		test('emits bindings for matching call expressions', () => {
			expect(packUnpackFacts.algorithmicBindings.length).toBeGreaterThan(0);

			const splitBindings = packUnpackFacts.algorithmicBindings.filter((b) => b.functionName.includes('split'));
			expect(splitBindings.length).toBeGreaterThan(0);
			for (const b of splitBindings) {
				expect(b.patternId).toBe('pack-unpack');
				expect(b.role).toBe('unpacker');
				expect(typeof b.bindingKey).toBe('string');
				expect(b.file).not.toContain('\\');
				expect(b.location.line).toBeGreaterThan(0);
			}
		});
	});

	describe('does not emit bindings for non-matching functions', () => {
		let hashVerifyFacts: TSCollectedFacts;
		beforeAll(async () => {
			const collector = new TSCollector({
				tsConfigFilePath: FIXTURE_TSCONFIG,
				rootDir: REPO_ROOT,
				logger: makeTestLogger(),
				algorithmicPatterns: [
					{
						id: 'hash-verify',
						roles: ['hasher'],
						matchers: [{ role: 'hasher', functionPattern: '^createHash$', literalArgIndex: 0 }],
					},
				],
			});
			hashVerifyFacts = await collector.collect();
		});

		test('does not emit bindings for non-matching functions', () => {
			expect(hashVerifyFacts.algorithmicBindings).toHaveLength(0);
		});
	});

	describe('template-literal bindings', () => {
		let templateFacts: TSCollectedFacts;
		beforeAll(async () => {
			const collector = new TSCollector({
				tsConfigFilePath: FIXTURE_TSCONFIG,
				rootDir: REPO_ROOT,
				logger: makeTestLogger(),
				algorithmicPatterns: [
					{
						id: 'pack-unpack',
						roles: ['packer', 'unpacker'],
						matchers: [
							{ role: 'packer', functionPattern: '^template-literal$', expressionKind: 'template' },
							{ role: 'unpacker', functionPattern: '\\.split$', literalArgIndex: 0 },
						],
					},
				],
			});
			templateFacts = await collector.collect();
		});

		test('emits template-literal bindings when expressionKind is template', () => {
			const templateBindings = templateFacts.algorithmicBindings.filter((b) => b.functionName === 'template-literal');
			expect(templateBindings.length).toBeGreaterThan(0);
			for (const b of templateBindings) {
				expect(b.patternId).toBe('pack-unpack');
				expect(b.role).toBe('packer');
			}
		});
	});

	describe('new expression bindings', () => {
		const tmpDir = resolve(import.meta.dir, '../../../tests/fixtures/new-expression-test');
		let newExprFacts: TSCollectedFacts;

		beforeAll(async () => {
			const srcDir = resolve(tmpDir, 'src');
			await mkdir(srcDir, { recursive: true });
			const tsConfigPath = resolve(tmpDir, 'tsconfig.json');
			await writeFile(tsConfigPath, JSON.stringify({ compilerOptions: {} }));
			await writeFile(resolve(srcDir, 'parse.ts'), 'const d = new Date("2024-01-01");\n');
			await writeFile(resolve(srcDir, 'call.ts'), 'const d = Date("2024-01-01");\n');

			const collector = new TSCollector({
				tsConfigFilePath: tsConfigPath,
				rootDir: REPO_ROOT,
				logger: makeTestLogger(),
				algorithmicPatterns: [
					{
						id: 'date-format',
						roles: ['parser'],
						matchers: [{ role: 'parser', functionPattern: '^Date$', literalArgIndex: 0, expressionKind: 'new' }],
					},
				],
			});
			newExprFacts = await collector.collect();
		});

		afterAll(async () => {
			await rm(tmpDir, { recursive: true, force: true });
		});

		test('emits bindings for matching new expressions', () => {
			const newBinding = newExprFacts.algorithmicBindings.find((b) => b.file.includes('parse'));
			const callBinding = newExprFacts.algorithmicBindings.find((b) => b.file.includes('call'));

			expect(newBinding).toBeDefined();
			expect(newBinding?.functionName).toBe('Date');
			expect(newBinding?.bindingKey).toBe('2024-01-01');
			expect(callBinding).toBeUndefined();
		});
	});

	describe('template-literal whitespace filtering', () => {
		const tmpDir = resolve(import.meta.dir, '../../../tests/fixtures/template-whitespace-test');
		let whitespaceFacts: TSCollectedFacts;

		beforeAll(async () => {
			const srcDir = resolve(tmpDir, 'src');
			await mkdir(srcDir, { recursive: true });
			const tsConfigPath = resolve(tmpDir, 'tsconfig.json');
			await writeFile(tsConfigPath, JSON.stringify({ compilerOptions: {} }));
			// biome-ignore lint/suspicious/noTemplateCurlyInString: writing TS source code as string literals
			await writeFile(resolve(srcDir, 'prefix.ts'), 'console.log(`\\n${heading}`);\n');
			// biome-ignore lint/suspicious/noTemplateCurlyInString: writing TS source code as string literals
			await writeFile(resolve(srcDir, 'suffix.ts'), 'proc.write(`${text}\\n`);\n');
			await writeFile(resolve(srcDir, 'split.ts'), 'const lines = buffer.split("\\n");\n');
			// biome-ignore lint/suspicious/noTemplateCurlyInString: writing TS source code as string literals
			await writeFile(resolve(srcDir, 'sep.ts'), 'const msg = `${header}\\n${body}`;\n');

			const collector = new TSCollector({
				tsConfigFilePath: tsConfigPath,
				rootDir: REPO_ROOT,
				logger: makeTestLogger(),
				algorithmicPatterns: [
					{
						id: 'pack-unpack',
						roles: ['packer', 'unpacker'],
						matchers: [
							{ role: 'packer', functionPattern: '^template-literal$', expressionKind: 'template' },
							{ role: 'unpacker', functionPattern: '\\.split$', literalArgIndex: 0 },
						],
					},
				],
			});
			whitespaceFacts = await collector.collect();
		});

		afterAll(async () => {
			await rm(tmpDir, { recursive: true, force: true });
		});

		test('does not emit bindings for whitespace-only prefix/suffix in template literals', () => {
			const prefixBinding = whitespaceFacts.algorithmicBindings.find((b) => b.file.includes('prefix'));
			const suffixBinding = whitespaceFacts.algorithmicBindings.find((b) => b.file.includes('suffix'));
			const splitBinding = whitespaceFacts.algorithmicBindings.find((b) => b.file.includes('split'));
			const sepBinding = whitespaceFacts.algorithmicBindings.find((b) => b.file.includes('sep'));

			expect(prefixBinding).toBeUndefined();
			expect(suffixBinding).toBeUndefined();
			expect(sepBinding).toBeDefined();
			expect(sepBinding?.bindingKey).toBe('\\n');
			expect(splitBinding).toBeDefined();
			expect(splitBinding?.bindingKey).toBe('\\n');
		});
	});
});

describe('TSCollector.collect() — callGraph fact', () => {
	test('provides callGraph in provideFacts', () => {
		const collector = new TSCollector({
			tsConfigFilePath: FIXTURE_TSCONFIG,
			rootDir: REPO_ROOT,
			logger: makeTestLogger(),
		});
		expect(collector.provideFacts).toContain(CALL_GRAPH_CAPABILITY);
	});

	test('returns callGraph with expected structure', () => {
		expect(Array.isArray(sharedFacts.callGraph.nodes)).toBe(true);
		expect(Array.isArray(sharedFacts.callGraph.edges)).toBe(true);
	});

	test('rejects with jelly stderr when callGraph is required and jelly fails', async () => {
		const collector = new TSCollector({
			tsConfigFilePath: FIXTURE_TSCONFIG,
			rootDir: REPO_ROOT,
			callGraph: { timeout: 0 },
			logger: makeTestLogger(),
		});
		await expect(collector.collect({ requiredFactKeys: new Set([CALL_GRAPH_CAPABILITY]) })).rejects.toThrow(
			/Call graph collection failed — jelly reported:/,
		);
	});

	test('applies exclude patterns to callGraph entryFiles and returns empty graph when all files are excluded', async () => {
		const permissionsLogger = makeTestLogger();
		const excludingPermissions = new TSCollector({
			tsConfigFilePath: FIXTURE_TSCONFIG,
			rootDir: REPO_ROOT,
			exclude: ['**/permissions.ts'],
			logger: permissionsLogger,
		});
		const permissionsExcludedFacts = await excludingPermissions.collect({
			requiredFactKeys: new Set([CALL_GRAPH_CAPABILITY]),
		});
		expect(permissionsExcludedFacts.callGraph.nodes.length).toBeGreaterThan(0);
		expect(permissionsExcludedFacts.callGraph.nodes.some((node) => node.file.endsWith('permissions.ts'))).toBe(false);
		expect(permissionsLogger.warnings).toHaveLength(0);

		const allExcludedLogger = makeTestLogger();
		const excludingAll = new TSCollector({
			tsConfigFilePath: FIXTURE_TSCONFIG,
			rootDir: REPO_ROOT,
			exclude: ['**/*.ts'],
			logger: allExcludedLogger,
		});
		const allExcludedFacts = await excludingAll.collect({
			requiredFactKeys: new Set([CALL_GRAPH_CAPABILITY]),
		});
		expect(allExcludedFacts.callGraph).toEqual({ nodes: [], edges: [] });
		expect(allExcludedLogger.warnings).toHaveLength(1);
		expect(allExcludedLogger.warnings[0]).toMatch(/no entry files/i);
	});
});

describe('TSCollector.collect() — mixed type-only imports deduplication', () => {
	const tmpDir = resolve(import.meta.dir, '../../../tests/fixtures/mixed-type-imports-test');
	let mixedFacts: TSCollectedFacts;

	beforeAll(async () => {
		const srcDir = resolve(tmpDir, 'src');
		await mkdir(srcDir, { recursive: true });
		const tsConfigPath = resolve(tmpDir, 'tsconfig.json');
		await writeFile(tsConfigPath, JSON.stringify({ compilerOptions: {} }));
		await writeFile(resolve(srcDir, 'dep.ts'), 'export type Foo = string;\nexport const bar = 1;\n');
		await writeFile(resolve(srcDir, 'index.ts'), "import { type Foo, bar } from './dep';\nexport const x = bar;\n");

		const collector = new TSCollector({
			tsConfigFilePath: tsConfigPath,
			rootDir: REPO_ROOT,
			logger: makeTestLogger(),
		});
		mixedFacts = await collector.collect();
	});

	afterAll(async () => {
		await rm(tmpDir, { recursive: true, force: true });
	});

	test('keeps both runtime and type-only DependsOn facts for a mixed import', () => {
		const depFacts = mixedFacts.dependsOn.filter(
			(dep) => dep.from.path.endsWith('src/index.ts') && dep.to.path.endsWith('src/dep.ts'),
		);
		expect(depFacts).toHaveLength(2);
		expect(depFacts.map((dep) => dep.isTypeOnly).sort()).toEqual([false, true]);
	});
});

describe('TSCollector.collect() — discovery fail-fast and node_modules exclusion', () => {
	test('throws before spawning workers when a glob matches zero tsconfigs', async () => {
		const tempRoot = await mkdtemp(join(os.tmpdir(), 'maat-discovery-empty-'));
		const workerSpy = spyOn(ThreadRunner.prototype, 'run');
		try {
			const collector = new TSCollector({
				tsConfigFilePath: 'packages/*/tsconfig.json',
				rootDir: tempRoot,
				logger: makeTestLogger(),
			});

			await expect(collector.collect({ requiredFactKeys: new Set([CONSTANTS_CAPABILITY]) })).rejects.toThrow(
				/tsconfig/i,
			);
			expect(workerSpy).not.toHaveBeenCalled();
		} finally {
			workerSpy.mockRestore();
			await rm(tempRoot, { recursive: true, force: true });
		}
	});

	test('throws before spawning workers when an explicit tsconfig path does not exist', async () => {
		const tempRoot = await mkdtemp(join(os.tmpdir(), 'maat-discovery-missing-'));
		const workerSpy = spyOn(ThreadRunner.prototype, 'run');
		try {
			const collector = new TSCollector({
				tsConfigFilePath: 'missing/tsconfig.json',
				rootDir: tempRoot,
				logger: makeTestLogger(),
			});

			await expect(collector.collect({ requiredFactKeys: new Set([CONSTANTS_CAPABILITY]) })).rejects.toThrow(
				/tsconfig/i,
			);
			expect(workerSpy).not.toHaveBeenCalled();
		} finally {
			workerSpy.mockRestore();
			await rm(tempRoot, { recursive: true, force: true });
		}
	});

	test('ignores tsconfig.json files inside node_modules when expanding globs', async () => {
		const tempRoot = await mkdtemp(join(os.tmpdir(), 'maat-discovery-nm-'));
		try {
			await mkdir(join(tempRoot, 'packages', 'app', 'src'), { recursive: true });
			await mkdir(join(tempRoot, 'node_modules', 'dep'), { recursive: true });
			await writeFile(join(tempRoot, 'packages', 'app', 'src', 'index.ts'), "export const APP = 'from-app';\n");
			await writeFile(
				join(tempRoot, 'packages', 'app', 'tsconfig.json'),
				JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'ESNext' }, include: ['src/**/*.ts'] }),
			);
			await writeFile(join(tempRoot, 'node_modules', 'dep', 'index.ts'), "export const DEP = 'from-dep';\n");
			await writeFile(
				join(tempRoot, 'node_modules', 'dep', 'tsconfig.json'),
				JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'ESNext' }, include: ['**/*.ts'] }),
			);

			const collector = new TSCollector({
				tsConfigFilePath: '**/tsconfig.json',
				rootDir: tempRoot,
				logger: makeTestLogger(),
			});
			const facts = await collector.collect({ requiredFactKeys: new Set([CONSTANTS_CAPABILITY]) });
			const values = facts.constants.map((c) => c.value);

			expect(values).toContain('from-app');
			expect(values).not.toContain('from-dep');
		} finally {
			await rm(tempRoot, { recursive: true, force: true });
		}
	});
});

describe('TSCollector.collect() — rootDir cache isolation and worker concurrency cap', () => {
	test('writes cache under rootDir when project is outside process.cwd()', async () => {
		const tempRoot = await mkdtemp(join(os.tmpdir(), 'maat-rootdir-iso-'));
		const cwdCacheDir = join(process.cwd(), '.maat', 'cache', 'collector-ts');
		const tempCacheDir = join(tempRoot, '.maat', 'cache', 'collector-ts');
		try {
			await mkdir(join(tempRoot, 'src'), { recursive: true });
			await writeFile(join(tempRoot, 'src', 'index.ts'), "export const ISO = 'isolated-value';\n");
			await writeFile(
				join(tempRoot, 'tsconfig.json'),
				JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'ESNext' }, include: ['src/**/*.ts'] }),
			);

			await rm(cwdCacheDir, { recursive: true, force: true });

			const collector = new TSCollector({
				tsConfigFilePath: 'tsconfig.json',
				rootDir: tempRoot,
				logger: makeTestLogger(),
			});
			const facts = await collector.collect({ requiredFactKeys: new Set([CONSTANTS_CAPABILITY]) });

			expect(facts.constants.map((c) => c.value)).toContain('isolated-value');
			expect(facts.constants[0]?.location.file).toBe('src/index.ts');
			expect(existsSync(tempCacheDir)).toBe(true);
			expect(existsSync(cwdCacheDir)).toBe(false);
		} finally {
			await rm(tempRoot, { recursive: true, force: true });
		}
	});

	test('caps concurrent workers at os.availableParallelism()', async () => {
		const tempRoot = await mkdtemp(join(os.tmpdir(), 'maat-worker-cap-'));
		const cap = 2;
		const parallelismSpy = spyOn(os, 'availableParallelism').mockReturnValue(cap);
		let inFlight = 0;
		let maxInFlight = 0;

		const workerSpy = spyOn(ThreadRunner.prototype, 'run').mockImplementation(async <_TInput, TOutput>() => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((r) => setTimeout(r, 20));
			inFlight -= 1;
			return {
				constants: [],
				dependsOn: [],
				functionSignatures: [],
				positionalAccesses: [],
				positionalSources: [],
				algorithmicBindings: [],
			} as TOutput;
		});

		try {
			const tsConfigs: string[] = [];
			for (let i = 0; i < 6; i++) {
				const pkgDir = join(tempRoot, `pkg-${i}`);
				await mkdir(pkgDir, { recursive: true });
				const tsConfigPath = join(pkgDir, 'tsconfig.json');
				await writeFile(tsConfigPath, JSON.stringify({ compilerOptions: {} }));
				tsConfigs.push(tsConfigPath);
			}

			const collector = new TSCollector({
				tsConfigFilePath: tsConfigs,
				rootDir: tempRoot,
				logger: makeTestLogger(),
			});
			await collector.collect({ requiredFactKeys: new Set([CONSTANTS_CAPABILITY]) });

			expect(workerSpy).toHaveBeenCalledTimes(6);
			expect(maxInFlight).toBeLessThanOrEqual(cap);
			expect(maxInFlight).toBeGreaterThan(0);
		} finally {
			workerSpy.mockRestore();
			parallelismSpy.mockRestore();
			await rm(tempRoot, { recursive: true, force: true });
		}
	});
});
