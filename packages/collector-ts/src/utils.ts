import type { SourceLocation } from '@maat-tools/vocabulary';
import type { Node } from 'ts-morph';

export function createLocation({
	file,
	line,
	column,
}: {
	file: string;
	line: number;
	column: number;
}): Required<SourceLocation> {
	return { file, line, column };
}

export function makeLocation(file: string, node: Node): Required<SourceLocation> {
	return createLocation({
		file,
		line: node.getStartLineNumber(),
		column: node.getStart() - node.getStartLinePos() + 1,
	});
}
