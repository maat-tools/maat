import { createHash } from 'node:crypto';
import type { FunctionSignature, Parameter, ReturnSite } from '@maat-tools/vocabulary';
import {
	type ArrowFunction,
	type FunctionDeclaration,
	type FunctionExpression,
	type MethodDeclaration,
	Node,
	type ReturnTypedNode,
	type SourceFile,
	SyntaxKind,
	type Type,
	type TypeNode,
} from 'ts-morph';
import { makeLocation } from './utils';

const GUARD_SNIPPET_MAX = 300;

type FunctionLikeNode = FunctionDeclaration | MethodDeclaration | ArrowFunction | FunctionExpression;

const FUNCTION_BOUNDARY_KINDS = new Set<SyntaxKind>([
	SyntaxKind.FunctionDeclaration,
	SyntaxKind.FunctionExpression,
	SyntaxKind.ArrowFunction,
	SyntaxKind.MethodDeclaration,
	SyntaxKind.GetAccessor,
	SyntaxKind.SetAccessor,
	SyntaxKind.Constructor,
]);

function computeCodeHash(node: Node): string {
	return createHash('sha256').update(node.getText().replace(/\s+/g, ' ').trim()).digest('hex');
}

function isOwnedByFunction(node: Node, func: FunctionLikeNode): boolean {
	let current = node.getParent();
	while (current) {
		if (current === func) {
			return true;
		}
		if (FUNCTION_BOUNDARY_KINDS.has(current.getKind())) {
			return false;
		}
		current = current.getParent();
	}
	return false;
}

function collectReturnSites(func: FunctionLikeNode, file: string): ReturnSite[] {
	const sites: ReturnSite[] = [];

	for (const returnStmt of func.getDescendantsOfKind(SyntaxKind.ReturnStatement)) {
		if (!isOwnedByFunction(returnStmt, func)) {
			continue;
		}
		const expr = returnStmt.getExpression();
		const value = expr ? expr.getText() : 'void';

		const guardParent = returnStmt.getParent()?.getParent();
		const guardSnippet = guardParent ? guardParent.getText().trim().slice(0, GUARD_SNIPPET_MAX) : undefined;

		sites.push({
			value,
			location: makeLocation(file, returnStmt),
			guardSnippet,
		});
	}

	return sites;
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

function unwrapPromiseType(type: Type): Type {
	let current = type;
	while (current.getSymbol()?.getName() === 'Promise') {
		const typeArgs = current.getTypeArguments();
		const [inner] = typeArgs;
		if (typeArgs.length !== 1 || !inner) {
			break;
		}
		current = inner;
	}
	return current;
}

function getOutputHeterogeneous(node: ReturnTypedNode): boolean {
	const returnTypeNode = unwrapPromiseTypeNode(node.getReturnTypeNode());
	const returnType = unwrapPromiseType(node.getReturnType());
	const returnTypeText = returnType.getText();
	const outputTypeSet = new Set<string>();

	if (Node.isTupleTypeNode(returnTypeNode)) {
		for (const el of returnTypeNode.getElements()) {
			outputTypeSet.add(el.getText());
		}
	} else if (returnType.isUnion() && !returnType.isBoolean()) {
		if (returnTypeText.includes('|')) {
			for (const t of returnTypeText.split('|').map((part) => part.trim())) {
				outputTypeSet.add(t);
			}
		} else {
			for (const member of returnType.getUnionTypes()) {
				outputTypeSet.add(member.getText());
			}
		}
	} else {
		outputTypeSet.add(returnTypeText);
	}

	return outputTypeSet.size > 1;
}

function collectParameters(node: FunctionLikeNode): {
	parameters: Parameter[];
	heterogeneous: boolean;
} {
	const params = node.getParameters();
	const parameters: Parameter[] = [];
	const typeSet = new Set<string>();

	for (let i = 0; i < params.length; i++) {
		const param = params[i];
		if (!param) {
			continue;
		}

		const typeNode = param.getTypeNode();
		const type = typeNode ? typeNode.getText() : 'unknown';
		typeSet.add(type);
		parameters.push({
			name: param.getName(),
			type,
			position: i,
		});
	}

	return { parameters, heterogeneous: typeSet.size > 1 };
}

function buildSignature({
	func,
	file,
	name,
	locationNode,
	exported,
}: {
	func: FunctionLikeNode;
	file: string;
	name: string;
	locationNode: Node;
	exported: boolean;
}): FunctionSignature {
	const { parameters, heterogeneous: inputHeterogeneous } = collectParameters(func);
	return {
		file,
		name,
		input: {
			parameters,
			heterogeneous: inputHeterogeneous,
		},
		output: {
			returnType: func.getReturnType().getText(),
			returnSites: collectReturnSites(func, file),
			heterogeneous: getOutputHeterogeneous(func),
		},
		location: makeLocation(file, locationNode),
		exported,
		codeHash: computeCodeHash(func),
	};
}

export function collectFunctionSignatures(sourceFile: SourceFile, file: string): FunctionSignature[] {
	const signatures: FunctionSignature[] = [];

	for (const func of sourceFile.getFunctions()) {
		signatures.push(
			buildSignature({
				func,
				file,
				name: func.getName() ?? 'anonymous',
				locationNode: func,
				exported: func.isExported(),
			}),
		);
	}

	for (const statement of sourceFile.getVariableStatements()) {
		const exported = statement.isExported();
		for (const decl of statement.getDeclarations()) {
			const initializer = decl.getInitializer();
			if (!initializer || (!Node.isArrowFunction(initializer) && !Node.isFunctionExpression(initializer))) {
				continue;
			}
			signatures.push(
				buildSignature({
					func: initializer,
					file,
					name: decl.getName(),
					locationNode: decl,
					exported,
				}),
			);
		}
	}

	for (const classDecl of sourceFile.getClasses()) {
		const classIsExported = classDecl.isExported() || classDecl.isDefaultExport();
		for (const method of classDecl.getMethods()) {
			const modifiers = method.getModifiers().map((m) => m.getText());
			const isPrivateName = Node.isPrivateIdentifier(method.getNameNode());
			const isMethodExported =
				classIsExported && !modifiers.includes('private') && !modifiers.includes('protected') && !isPrivateName;

			signatures.push(
				buildSignature({
					func: method,
					file,
					name: `${classDecl.getName()}.${method.getName()}`,
					locationNode: method,
					exported: isMethodExported,
				}),
			);
		}
	}

	return signatures;
}
