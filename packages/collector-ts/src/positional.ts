import type { PositionalAccess, PositionalSource } from '@maat-tools/vocabulary';
import {
	type ArrowFunction,
	type FunctionDeclaration,
	type FunctionExpression,
	type MethodDeclaration,
	Node,
	type SourceFile,
	SyntaxKind,
	type TupleTypeNode,
	type TypeNode,
} from 'ts-morph';
import { toProjectRelativePath } from './dependencies';
import { makeLocation } from './utils';

const POSITIONAL_API_CALLS = ['split', 'match', 'matchAll', 'Object.values', 'Object.entries'];

type FunctionLikeNode = FunctionDeclaration | MethodDeclaration | ArrowFunction | FunctionExpression;

function isPositionalApiCall(name: string): boolean {
	return POSITIONAL_API_CALLS.some((api) => name.endsWith(`.${api}`) || name === api);
}

function heterogeneous(positions: { type: string }[]): boolean {
	return new Set(positions.map((p) => p.type)).size > 1;
}

function tupleNodePositions(node: TupleTypeNode): { index: number; type: string }[] {
	return node.getElements().map((el, i) => ({ index: i, type: el.getText() }));
}

function unwrapPromiseTypeNode(typeNode: TypeNode | undefined): TypeNode | undefined {
	let current = typeNode;
	while (current && Node.isTypeReference(current) && current.getTypeName().getText() === 'Promise') {
		const [inner] = current.getTypeArguments();
		if (!inner) {
			break;
		}
		current = inner;
	}
	return current;
}

function formatOriginName(decl: Node, symbolName: string): string {
	if (Node.isMethodDeclaration(decl)) {
		const parent = decl.getParent();
		if (Node.isClassDeclaration(parent)) {
			const className = parent.getName();
			if (className) {
				return `${className}.${symbolName}`;
			}
		}
	}
	return symbolName;
}

function resolveOrigin(expr: Node, rootDir: string): { file: string; name: string } | undefined {
	const rawSymbol = expr.getSymbol();
	const sym = rawSymbol?.getAliasedSymbol() ?? rawSymbol;
	if (!sym) {
		return undefined;
	}

	const [firstDecl] = sym.getDeclarations();
	if (!firstDecl) {
		return undefined;
	}

	if (Node.isVariableDeclaration(firstDecl)) {
		const initializer = firstDecl.getInitializer();

		if (Node.isCallExpression(initializer)) {
			const calleeRaw = initializer.getExpression().getSymbol();
			const calleeSym = calleeRaw?.getAliasedSymbol() ?? calleeRaw;
			const [calleeDecl] = calleeSym?.getDeclarations() ?? [];
			if (calleeSym && calleeDecl) {
				return {
					file: toProjectRelativePath(rootDir, calleeDecl.getSourceFile().getFilePath()),
					name: formatOriginName(calleeDecl, calleeSym.getName()),
				};
			}
		}
	}

	return {
		file: toProjectRelativePath(rootDir, firstDecl.getSourceFile().getFilePath()),
		name: formatOriginName(firstDecl, sym.getName()),
	};
}

function extractFunctionPositionalSource({
	func,
	file,
	name,
	locationNode,
}: {
	func: FunctionLikeNode;
	file: string;
	name: string;
	locationNode: Node;
}): PositionalSource | undefined {
	const location = makeLocation(file, locationNode);
	const returnTypeNode = unwrapPromiseTypeNode(func.getReturnTypeNode());

	if (Node.isTupleTypeNode(returnTypeNode)) {
		const positions = tupleNodePositions(returnTypeNode);
		return { file, type: 'function', name, positions, isHeterogeneous: heterogeneous(positions), location };
	}

	if (Node.isArrowFunction(func)) {
		const body = func.getBody();
		if (Node.isArrayLiteralExpression(body)) {
			const elements = body.getElements();
			if (elements.length > 0) {
				const positions = elements.map((el, i) => ({ index: i, type: el.getType().getText(el) }));
				return { file, type: 'function', name, positions, isHeterogeneous: heterogeneous(positions), location };
			}
		}
	}

	for (const ret of func.getDescendantsOfKind(SyntaxKind.ReturnStatement)) {
		const expr = ret.getExpression();
		if (!Node.isArrayLiteralExpression(expr)) {
			continue;
		}

		const elements = expr.getElements();
		if (!elements.length) {
			continue;
		}

		const positions = elements.map((el, i) => ({ index: i, type: el.getType().getText(el) }));
		return { file, type: 'function', name, positions, isHeterogeneous: heterogeneous(positions), location };
	}

	return undefined;
}

export function collectPositionalSources(sourceFile: SourceFile, file: string): PositionalSource[] {
	const sources: PositionalSource[] = [];
	const sourceMap = new Map<string, PositionalSource>();
	const functionVariableDecls = new Set<Node>();

	function pushSource(source: PositionalSource): void {
		sources.push(source);
		sourceMap.set(source.name, source);
	}

	for (const func of sourceFile.getFunctions()) {
		const source = extractFunctionPositionalSource({
			func,
			file,
			name: func.getName() ?? 'anonymous',
			locationNode: func,
		});
		if (source) {
			pushSource(source);
		}
	}

	for (const statement of sourceFile.getVariableStatements()) {
		for (const decl of statement.getDeclarations()) {
			const initializer = decl.getInitializer();
			if (!initializer || (!Node.isArrowFunction(initializer) && !Node.isFunctionExpression(initializer))) {
				continue;
			}
			functionVariableDecls.add(decl);
			const source = extractFunctionPositionalSource({
				func: initializer,
				file,
				name: decl.getName(),
				locationNode: decl,
			});
			if (source) {
				pushSource(source);
			}
		}
	}

	for (const classDecl of sourceFile.getClasses()) {
		for (const method of classDecl.getMethods()) {
			const returnTypeNode = unwrapPromiseTypeNode(method.getReturnTypeNode());
			if (!Node.isTupleTypeNode(returnTypeNode)) {
				continue;
			}

			const positions = tupleNodePositions(returnTypeNode);
			pushSource({
				file,
				type: 'function',
				name: `${classDecl.getName()}.${method.getName()}`,
				positions,
				isHeterogeneous: heterogeneous(positions),
				location: makeLocation(file, method),
			});
		}
	}

	for (const varDecl of sourceFile.getVariableDeclarations()) {
		if (functionVariableDecls.has(varDecl)) {
			continue;
		}
		const initializer = varDecl.getInitializer();
		if (!initializer) {
			continue;
		}

		const name = varDecl.getName();
		const location = makeLocation(file, varDecl);

		if (Node.isArrayLiteralExpression(initializer)) {
			const positions = initializer.getElements().map((el, i) => ({
				index: i,
				type: el.getType().getBaseTypeOfLiteralType().getText(el),
			}));
			pushSource({ file, type: 'variable', name, positions, isHeterogeneous: heterogeneous(positions), location });
		} else if (Node.isAsExpression(initializer)) {
			const typeNode = initializer.getTypeNode();
			if (!Node.isTupleTypeNode(typeNode)) {
				continue;
			}

			const positions = tupleNodePositions(typeNode);
			pushSource({ file, type: 'variable', name, positions, isHeterogeneous: heterogeneous(positions), location });
		} else if (Node.isCallExpression(initializer)) {
			const calledName = initializer.getExpression().getText();
			const source = sourceMap.get(calledName);
			if (source) {
				pushSource({
					file,
					type: 'variable',
					name,
					positions: source.positions,
					isHeterogeneous: source.isHeterogeneous,
					location,
				});
			} else if (isPositionalApiCall(calledName)) {
				pushSource({
					file,
					type: 'variable',
					name,
					positions: [{ index: 0, type: 'unknown' }],
					isHeterogeneous: false,
					location,
				});
			}
		}
	}

	return sources;
}

export function collectPositionalAccesses(sourceFile: SourceFile, file: string, rootDir: string): PositionalAccess[] {
	const accesses: PositionalAccess[] = [];

	for (const node of sourceFile.getDescendantsOfKind(SyntaxKind.ElementAccessExpression)) {
		const argument = node.getArgumentExpression();
		if (!argument || argument.getKind() === SyntaxKind.StringLiteral) {
			continue;
		}

		const expr = node.getExpression();
		const isCall = Node.isCallExpression(expr);
		const targetExpr = isCall ? expr.getExpression() : expr;
		const name = isCall ? expr.getText().replace(/\(.*\)$/, '') : expr.getText();
		const base = {
			file,
			name,
			type: isCall ? ('function' as const) : ('variable' as const),
			origin: resolveOrigin(targetExpr, rootDir),
			accessKind: 'index' as const,
			location: makeLocation(file, node),
		};

		accesses.push({
			...base,
			accessedIndex: Node.isNumericLiteral(argument) ? parseInt(argument.getLiteralText(), 10) : argument.getText(),
		});
	}

	for (const varDecl of sourceFile.getVariableDeclarations()) {
		const nameNode = varDecl.getNameNode();
		if (!Node.isArrayBindingPattern(nameNode)) {
			continue;
		}

		const initializer = varDecl.getInitializer();
		if (!initializer) {
			continue;
		}

		const isCall = Node.isCallExpression(initializer);
		const targetExpr = isCall ? initializer.getExpression() : initializer;
		const name = isCall ? initializer.getExpression().getText() : initializer.getText();
		const elements = nameNode.getElements();

		for (let i = 0; i < elements.length; i++) {
			accesses.push({
				file,
				name,
				type: isCall ? 'function' : 'variable',
				origin: resolveOrigin(targetExpr, rootDir),
				accessedIndex: i,
				accessKind: 'destructuring',
				location: makeLocation(file, varDecl),
			});
		}
	}

	return accesses;
}
