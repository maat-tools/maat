import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import type { DependsOn } from '@maat-tools/vocabulary';
import { type Node, type SourceFile, type StandardizedFilePath, SyntaxKind } from 'ts-morph';
import { makeLocation } from './utils';

type PackageInfo = { name: string; rootPath: string };

const packageInformationCache = new Map<string, PackageInfo | null>();

export function toProjectRelativePath(projectRoot: string, filePath: string): string {
	return relative(projectRoot, filePath).replace(/\\/g, '/');
}

function cacheVisited(projectRoot: string, visited: string[], value: PackageInfo | null): void {
	for (const dir of visited) {
		packageInformationCache.set(`${projectRoot}\0${dir}`, value);
	}
}

function readPackageName(pkgPath: string): string | null | 'invalid' {
	try {
		const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf-8'));
		if (typeof parsed === 'object' && parsed !== null && 'name' in parsed && typeof parsed.name === 'string') {
			return parsed.name;
		}
		return null;
	} catch {
		return 'invalid';
	}
}

function resolvePackageInformation(filePath: string, projectRoot: string): PackageInfo | null {
	let dir = dirname(filePath);
	const visited: string[] = [];

	while (true) {
		const cacheKey = `${projectRoot}\0${dir}`;
		if (packageInformationCache.has(cacheKey)) {
			const cached = packageInformationCache.get(cacheKey) ?? null;
			cacheVisited(projectRoot, visited, cached);
			return cached;
		}

		visited.push(dir);

		const pkgPath = resolve(dir, 'package.json');
		if (existsSync(pkgPath)) {
			const name = readPackageName(pkgPath);
			if (name === 'invalid') {
				cacheVisited(projectRoot, visited, null);
				return null;
			}
			if (name !== null) {
				const info = { name, rootPath: toProjectRelativePath(projectRoot, dir) };
				cacheVisited(projectRoot, visited, info);
				return info;
			}
		}

		const parent = dirname(dir);
		if (parent === dir) {
			break;
		}
		dir = parent;
	}

	cacheVisited(projectRoot, visited, null);
	return null;
}

function internalImport(specifier: string): boolean {
	return specifier.startsWith('.') || specifier.startsWith('..');
}

function resolveModuleTarget({
	resolvedSourceFile,
	value,
	absoluteFile,
	projectRoot,
}: {
	resolvedSourceFile: SourceFile | undefined;
	value: string;
	absoluteFile: StandardizedFilePath;
	projectRoot: string;
}): { isExternal: boolean; path: string } {
	if (resolvedSourceFile) {
		if (resolvedSourceFile.isInNodeModules() || resolvedSourceFile.isFromExternalLibrary()) {
			return { isExternal: true, path: value };
		}
		return { isExternal: false, path: toProjectRelativePath(projectRoot, resolvedSourceFile.getFilePath()) };
	}

	const isExternal = !internalImport(value);
	return {
		isExternal,
		path: isExternal ? value : toProjectRelativePath(projectRoot, resolve(dirname(absoluteFile), value)),
	};
}

function buildDependsOn({
	file,
	projectRoot,
	node,
	value,
	absoluteFile,
	resolvedSourceFile,
	isTypeOnly,
	packageInfo,
}: {
	file: string;
	projectRoot: string;
	absoluteFile: StandardizedFilePath;
	node: Node;
	value: string;
	resolvedSourceFile?: SourceFile;
	isTypeOnly: boolean;
	packageInfo: PackageInfo | null;
}): DependsOn {
	const target = resolveModuleTarget({ resolvedSourceFile, value, absoluteFile, projectRoot });
	return {
		from: {
			path: toProjectRelativePath(projectRoot, absoluteFile),
			location: makeLocation(file, node),
			...(packageInfo ? { package: { name: packageInfo.name, rootPath: packageInfo.rootPath } } : {}),
		},
		to: {
			path: target.path,
			isExternal: target.isExternal,
			...(target.isExternal ? { package: { name: value } } : {}),
		},
		isTypeOnly,
	};
}

export function collectDependsOn({
	sourceFile,
	file,
	projectRoot,
}: {
	sourceFile: SourceFile;
	file: string;
	projectRoot: string;
}): DependsOn[] {
	const absoluteFile = sourceFile.getFilePath();
	const packageInfo = resolvePackageInformation(absoluteFile, projectRoot);

	const requireCalls = sourceFile
		.getDescendantsOfKind(SyntaxKind.CallExpression)
		.filter((call) => call.getExpression().getText() === 'require')
		.map((call) => {
			const arg = call.getArguments()[0];
			const value = arg?.getText().slice(1, -1) ?? '';

			if (!arg || arg.getKind() !== SyntaxKind.StringLiteral) {
				return undefined;
			}

			return buildDependsOn({
				file,
				projectRoot,
				absoluteFile,
				node: arg,
				value,
				isTypeOnly: false,
				packageInfo,
			});
		})
		.filter((call) => call !== undefined) as DependsOn[];

	const dynamicImportCalls = sourceFile
		.getDescendantsOfKind(SyntaxKind.CallExpression)
		.filter((call) => call.getExpression().getKind() === SyntaxKind.ImportKeyword)
		.map((call) => {
			const arg = call.getArguments()[0];
			if (!arg || arg.getKind() !== SyntaxKind.StringLiteral) {
				return undefined;
			}
			const value = arg.getText().slice(1, -1);
			return buildDependsOn({
				file,
				projectRoot,
				absoluteFile,
				node: arg,
				value,
				isTypeOnly: false,
				packageInfo,
			});
		})
		.filter((d): d is DependsOn => d !== undefined);

	const importCalls = sourceFile.getImportDeclarations().flatMap((decl) => {
		const value = decl.getModuleSpecifierValue();
		const resolvedSourceFile = decl.getModuleSpecifierSourceFile();
		const node = decl.getModuleSpecifier();

		if (decl.isTypeOnly()) {
			return [
				buildDependsOn({
					file,
					projectRoot,
					absoluteFile,
					node,
					value,
					resolvedSourceFile,
					isTypeOnly: true,
					packageInfo,
				}),
			];
		}

		const namedImports = decl.getNamedImports();
		const hasTypeOnlyImport = namedImports.some((named) => named.isTypeOnly());
		const hasRuntimeImport =
			decl.getDefaultImport() !== undefined ||
			decl.getNamespaceImport() !== undefined ||
			namedImports.length === 0 ||
			namedImports.some((named) => !named.isTypeOnly());

		const isTypeOnlyFlags: boolean[] = [];
		if (hasRuntimeImport) {
			isTypeOnlyFlags.push(false);
		}
		if (hasTypeOnlyImport) {
			isTypeOnlyFlags.push(true);
		}

		return isTypeOnlyFlags.map((isTypeOnly) =>
			buildDependsOn({
				file,
				projectRoot,
				absoluteFile,
				node,
				value,
				resolvedSourceFile,
				isTypeOnly,
				packageInfo,
			}),
		);
	});

	const exportCalls = sourceFile.getExportDeclarations().flatMap((decl) => {
		const moduleSpecifier = decl.getModuleSpecifier();
		const value = decl.getModuleSpecifierValue();
		if (!moduleSpecifier || !value) {
			return [];
		}
		const resolvedSourceFile = decl.getModuleSpecifierSourceFile();

		if (decl.isTypeOnly()) {
			return [
				buildDependsOn({
					file,
					projectRoot,
					absoluteFile,
					node: moduleSpecifier,
					value,
					resolvedSourceFile,
					isTypeOnly: true,
					packageInfo,
				}),
			];
		}

		const namedExports = decl.getNamedExports();
		const hasTypeOnlyExport = namedExports.some((named) => named.isTypeOnly());
		const hasRuntimeExport = namedExports.length === 0 || namedExports.some((named) => !named.isTypeOnly());

		const isTypeOnlyFlags: boolean[] = [];
		if (hasRuntimeExport) {
			isTypeOnlyFlags.push(false);
		}
		if (hasTypeOnlyExport) {
			isTypeOnlyFlags.push(true);
		}

		return isTypeOnlyFlags.map((isTypeOnly) =>
			buildDependsOn({
				file,
				projectRoot,
				absoluteFile,
				node: moduleSpecifier,
				value,
				resolvedSourceFile,
				isTypeOnly,
				packageInfo,
			}),
		);
	});

	return [...requireCalls, ...dynamicImportCalls, ...importCalls, ...exportCalls];
}
