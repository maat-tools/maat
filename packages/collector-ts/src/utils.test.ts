import { describe, expect, test } from 'bun:test';
import { Project } from 'ts-morph';
import { createLocation, makeLocation } from './utils';

describe('createLocation()', () => {
	test('returns file, line, and 1-based column', () => {
		const location = createLocation({ file: 'src/index.ts', line: 3, column: 5 });
		expect(location).toEqual({ file: 'src/index.ts', line: 3, column: 5 });
	});
});

describe('makeLocation()', () => {
	test('returns file, line, and column for a node', () => {
		const project = new Project({ useInMemoryFileSystem: true });
		const sourceFile = project.createSourceFile('src/index.ts', 'const x = 1;');
		const node = sourceFile.getVariableDeclaration('x');
		if (!node) {
			throw new Error('expected a variable declaration');
		}
		const location = makeLocation('src/index.ts', node);
		expect(location.file).toBe('src/index.ts');
		expect(location.line).toBe(1);
		expect(location.column).toBe(7);
	});

	test('returns 1-based column within line on subsequent lines', () => {
		const project = new Project({ useInMemoryFileSystem: true });
		const sourceFile = project.createSourceFile('src/index.ts', 'const a = 1;\n      const target = 2;');
		const node = sourceFile.getVariableDeclaration('target');
		if (!node) {
			throw new Error('expected a variable declaration');
		}
		const location = makeLocation('src/index.ts', node.getParent().getParent());
		expect(location.file).toBe('src/index.ts');
		expect(location.line).toBe(2);
		expect(location.column).toBe(7);
	});
});
