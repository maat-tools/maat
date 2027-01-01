import type { Constant } from '@maat-tools/vocabulary';
import { Node, type SourceFile, SyntaxKind } from 'ts-morph';
import { makeLocation } from './utils';

type Context = 'import' | 'export' | 'argument' | 'return' | 'condition' | 'assignment' | 'other';

const PARENT_CONTEXT_MAP: Partial<Record<SyntaxKind, Context>> = {
	[SyntaxKind.ImportDeclaration]: 'import',
	[SyntaxKind.ExportDeclaration]: 'import',
	[SyntaxKind.ModuleDeclaration]: 'import',
	[SyntaxKind.ExternalModuleReference]: 'import',
	[SyntaxKind.Decorator]: 'import',
	[SyntaxKind.PropertySignature]: 'other',
	[SyntaxKind.MethodSignature]: 'other',
	[SyntaxKind.CallExpression]: 'argument',
	[SyntaxKind.NewExpression]: 'argument',
	[SyntaxKind.ReturnStatement]: 'return',
	[SyntaxKind.BinaryExpression]: 'condition',
	[SyntaxKind.ConditionalExpression]: 'condition',
};

function inferContext(parentKind: SyntaxKind | undefined): Context {
	if (parentKind === undefined) {
		return 'assignment';
	}
	return PARENT_CONTEXT_MAP[parentKind] ?? 'assignment';
}

function isModuleLoadArgument(node: Node, parent: Node | undefined): boolean {
	if (!Node.isCallExpression(parent)) {
		return false;
	}
	if (!parent.getArguments().includes(node)) {
		return false;
	}
	const expression = parent.getExpression();
	return expression.getKind() === SyntaxKind.ImportKeyword || expression.getText() === 'require';
}

function isNegativeNumericParent(parent: Node | undefined): boolean {
	return Node.isPrefixUnaryExpression(parent) && parent.getOperatorToken() === SyntaxKind.MinusToken;
}

function isInsideLiteralType(node: Node): boolean {
	const parent = node.getParent();
	if (!parent) {
		return false;
	}
	if (parent.getKind() === SyntaxKind.LiteralType) {
		return true;
	}
	return isNegativeNumericParent(parent) && parent.getParent()?.getKind() === SyntaxKind.LiteralType;
}

export function collectConstants(sourceFile: SourceFile, file: string): Constant[] {
	const constants: Constant[] = [];

	for (const node of sourceFile.getDescendants()) {
		const kind = node.getKind();
		if (kind !== SyntaxKind.StringLiteral && kind !== SyntaxKind.NumericLiteral) {
			continue;
		}
		if (isInsideLiteralType(node)) {
			continue;
		}

		const parent = node.getParent();
		if (kind === SyntaxKind.StringLiteral) {
			const context = inferContext(parent?.getKind());
			if (context === 'import' || context === 'other') {
				continue;
			}
			if (isModuleLoadArgument(node, parent)) {
				continue;
			}
			const isTypeofOperand =
				Node.isBinaryExpression(parent) &&
				(parent.getLeft().getKind() === SyntaxKind.TypeOfExpression ||
					parent.getRight().getKind() === SyntaxKind.TypeOfExpression);
			if (isTypeofOperand) {
				continue;
			}
			constants.push({
				kind: 'string',
				value: node.getText().slice(1, -1),
				file,
				location: makeLocation(file, node),
			});
			continue;
		}

		const isNegative = isNegativeNumericParent(parent);
		const targetNode = isNegative && parent ? parent : node;
		constants.push({
			kind: 'number',
			value: isNegative ? `-${node.getText()}` : node.getText(),
			file,
			location: makeLocation(file, targetNode),
		});
	}

	return constants;
}
