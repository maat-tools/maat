import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { LOGGER_BRAND, type Logger } from '@maat-tools/contracts';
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

// Collected once for the whole file — all FIXTURE_TSCONFIG tests share this result
let sharedFacts: TSCollectedFacts;
beforeAll(async () => {
	const collector = new TSCollector({ tsConfigFilePath: FIXTURE_TSCONFIG, logger: makeTestLogger() });
	sharedFacts = await collector.collect();
});

describe('TSCollector', () => {
	test('advertises all supported facts', () => {
		const collector = new TSCollector({ tsConfigFilePath: FIXTURE_TSCONFIG, logger: makeTestLogger() });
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
		const collector = new TSCollector({ tsConfigFilePath: CROSS_PACKAGE_TSCONFIG, logger: makeTestLogger() });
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
		const collector = new TSCollector({ tsConfigFilePath: FIXTURE_TSCONFIG, logger: makeTestLogger() });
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
		const collector = new TSCollector({ tsConfigFilePath: FIXTURE_TSCONFIG, logger: makeTestLogger() });
		expect(collector.provideFacts).toContain(CALL_GRAPH_CAPABILITY);
	});

	test('returns callGraph with expected structure', () => {
		expect(Array.isArray(sharedFacts.callGraph.nodes)).toBe(true);
		expect(Array.isArray(sharedFacts.callGraph.edges)).toBe(true);
	});

	test('rejects with jelly stderr when callGraph is required and jelly fails', async () => {
		const collector = new TSCollector({
			tsConfigFilePath: FIXTURE_TSCONFIG,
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

		const collector = new TSCollector({ tsConfigFilePath: tsConfigPath, logger: makeTestLogger() });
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
