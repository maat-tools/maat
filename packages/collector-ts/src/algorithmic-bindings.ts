import type { AlgorithmicBinding, AlgorithmicPattern } from '@maat-tools/vocabulary';
import { Node, type SourceFile, SyntaxKind, type TemplateExpression } from 'ts-morph';
import { makeLocation } from './utils';

type CompiledTemplateMatcher = {
	patternId: string;
	role: string;
	patternRolesCount: number;
};

type CompiledCallMatcher = {
	patternId: string;
	role: string;
	patternRolesCount: number;
	functionRegex: RegExp;
	literalArgIndex: number;
};

type CompiledMatchers = {
	template: CompiledTemplateMatcher[];
	call: CompiledCallMatcher[];
	new: CompiledCallMatcher[];
};

function getContainingFunctionName(node: Node): string | null {
	let current: Node | undefined = node.getParent();
	while (current) {
		if (Node.isFunctionDeclaration(current)) {
			return current.getName() ?? 'anonymous';
		}
		if (Node.isMethodDeclaration(current)) {
			const classDecl = current.getParent();
			if (Node.isClassDeclaration(classDecl)) {
				return `${classDecl.getName()}.${current.getName()}`;
			}
			return current.getName();
		}
		if (Node.isArrowFunction(current)) {
			const parent = current.getParent();
			if (Node.isVariableDeclaration(parent)) {
				return parent.getName();
			}
			return 'arrow';
		}
		current = current.getParent();
	}
	return null;
}

function buildBinding(params: {
	patternId: string;
	role: string;
	bindingKey: string;
	functionName: string;
	file: string;
	node: Node;
	containingFunction: string | null;
	patternRolesCount: number;
}): AlgorithmicBinding {
	return {
		patternId: params.patternId,
		role: params.role,
		bindingKey: params.bindingKey,
		functionName: params.functionName,
		file: params.file,
		location: makeLocation(params.file, params.node),
		containingFunction: params.containingFunction,
		patternRolesCount: params.patternRolesCount,
	};
}

function extractTemplateSegments(templateNode: TemplateExpression): string[] {
	const segments: string[] = [];
	const spans = templateNode.getTemplateSpans();

	// Head: "`text${"  → extract text between backtick and "${"
	const headLiteral = templateNode.getHead().getText().slice(1, -2);
	if (headLiteral.length > 0 && !/^(\s|\\[ntrfv0])+$/.test(headLiteral)) {
		segments.push(headLiteral);
	}

	for (let i = 0; i < spans.length; i++) {
		const span = spans[i];
		if (!span) {
			continue;
		}
		const literalText = span.getLiteral().getText();
		const isLast = i === spans.length - 1;
		// Middle: "}text${" → slice(1, -2) removes "}" and "${"
		// Tail:   "}text`"  → slice(1, -1) removes "}" and "`"
		const text = isLast ? literalText.slice(1, -1) : literalText.slice(1, -2);
		if (text.length > 0 && !(isLast && /^(\s|\\[ntrfv0])+$/.test(text))) {
			segments.push(text);
		}
	}

	return segments;
}

function compileRegex({
	patternId,
	role,
	functionPattern,
}: {
	patternId: string;
	role: string;
	functionPattern: string;
}): RegExp {
	try {
		return new RegExp(functionPattern);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Invalid regex for algorithmic pattern "${patternId}" role "${role}": "${functionPattern}" (${message})`,
		);
	}
}

function compileMatchers(patterns: AlgorithmicPattern[]): CompiledMatchers {
	const compiled: CompiledMatchers = {
		template: [],
		call: [],
		new: [],
	};

	for (const pattern of patterns) {
		const patternRolesCount = pattern.roles.length;
		for (const matcher of pattern.matchers) {
			const expressionKind = matcher.expressionKind ?? 'call';
			if (expressionKind === 'template') {
				compiled.template.push({
					patternId: pattern.id,
					role: matcher.role,
					patternRolesCount,
				});
				continue;
			}
			if (matcher.literalArgIndex === undefined) {
				throw new Error(
					`Algorithmic pattern "${pattern.id}" role "${matcher.role}" must specify literalArgIndex or expressionKind: 'template'`,
				);
			}
			const entry: CompiledCallMatcher = {
				patternId: pattern.id,
				role: matcher.role,
				patternRolesCount,
				functionRegex: compileRegex({
					patternId: pattern.id,
					role: matcher.role,
					functionPattern: matcher.functionPattern,
				}),
				literalArgIndex: matcher.literalArgIndex,
			};
			compiled[expressionKind].push(entry);
		}
	}

	return compiled;
}

export function collectAlgorithmicBindings(
	sourceFile: SourceFile,
	file: string,
	patterns: AlgorithmicPattern[],
): AlgorithmicBinding[] {
	if (patterns.length === 0) {
		return [];
	}

	const compiled = compileMatchers(patterns);
	const bindings: AlgorithmicBinding[] = [];

	for (const node of sourceFile.getDescendants()) {
		if (Node.isTemplateExpression(node) && compiled.template.length > 0) {
			const segments = extractTemplateSegments(node);
			if (segments.length === 0) {
				continue;
			}
			const containingFunction = getContainingFunctionName(node);
			for (const matcher of compiled.template) {
				for (const segment of segments) {
					bindings.push(
						buildBinding({
							patternId: matcher.patternId,
							role: matcher.role,
							bindingKey: segment,
							functionName: 'template-literal',
							file,
							node,
							containingFunction,
							patternRolesCount: matcher.patternRolesCount,
						}),
					);
				}
			}
			continue;
		}

		const isCall = Node.isCallExpression(node);
		const isNew = Node.isNewExpression(node);
		if (!isCall && !isNew) {
			continue;
		}
		const matchers = isNew ? compiled.new : compiled.call;
		if (matchers.length === 0) {
			continue;
		}

		const calledName = node.getExpression().getText();
		const args = node.getArguments();
		const containingFunction = getContainingFunctionName(node);
		for (const matcher of matchers) {
			if (!matcher.functionRegex.test(calledName)) {
				continue;
			}
			const arg = args[matcher.literalArgIndex];
			if (!arg || arg.getKind() !== SyntaxKind.StringLiteral) {
				continue;
			}
			bindings.push(
				buildBinding({
					patternId: matcher.patternId,
					role: matcher.role,
					bindingKey: arg.getText().slice(1, -1),
					functionName: calledName,
					file,
					node,
					containingFunction,
					patternRolesCount: matcher.patternRolesCount,
				}),
			);
		}
	}

	return bindings;
}
