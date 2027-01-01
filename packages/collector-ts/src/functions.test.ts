import { afterEach, describe, expect, test } from 'bun:test';
import { Project } from 'ts-morph';
import { collectFunctionSignatures } from './functions';

const sharedProject = new Project({ useInMemoryFileSystem: true });

function sourceFromCode(source: string) {
	const file = 'src/index.ts';
	const sourceFile = sharedProject.createSourceFile(file, source, { overwrite: true });
	return { sourceFile, file };
}

afterEach(() => {
	for (const sourceFile of sharedProject.getSourceFiles()) {
		sharedProject.removeSourceFile(sourceFile);
	}
});

describe('collectFunctionSignatures() — functions', () => {
	test('captures exported functions', () => {
		const { sourceFile, file } = sourceFromCode(
			'export function greet(name: string): string { return "Hello, " + name + "!"; }',
		);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn).toBeDefined();
		expect(fn?.name).toBe('greet');
		expect(fn?.file).toBe(file);
		expect(fn?.exported).toBe(true);
	});

	test('captures non-exported functions', () => {
		const { sourceFile, file } = sourceFromCode('function hidden(): void {}');
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.name).toBe('hidden');
		expect(fn?.exported).toBe(false);
	});

	test('collects parameters with types and positions', () => {
		const { sourceFile, file } = sourceFromCode(
			'export function sendEmail(firstName: string, lastName: string, email: string, subject: string, body: string): void {}',
		);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.input.parameters).toHaveLength(5);
		expect(fn?.input.parameters[0]).toEqual({ name: 'firstName', type: 'string', position: 0 });
		expect(fn?.input.parameters[4]).toEqual({ name: 'body', type: 'string', position: 4 });
	});

	test('flags homogeneous input types', () => {
		const { sourceFile, file } = sourceFromCode(
			'export function sendEmail(firstName: string, lastName: string): void {}',
		);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.input.heterogeneous).toBe(false);
	});

	test('flags heterogeneous input types', () => {
		const { sourceFile, file } = sourceFromCode(
			'export function createUser(name: string, email: string, age: number, isAdmin: boolean): void {}',
		);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.input.heterogeneous).toBe(true);
	});

	test('captures output returnType for void function', () => {
		const { sourceFile, file } = sourceFromCode('export function noop(): void {}');
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.output.returnType).toBe('void');
	});

	test('captures output returnType for union type', () => {
		const { sourceFile, file } = sourceFromCode(`
			interface User { id: number; }
			export function findById(id: number): User | undefined { return undefined; }
		`);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.output.returnType).toContain('User | undefined');
	});

	test('flags output homogeneous for single return type', () => {
		const { sourceFile, file } = sourceFromCode('export function greet(): string { return "hi"; }');
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.output.heterogeneous).toBe(false);
		expect(fn?.output.returnType).toBe('string');
	});

	test('flags output heterogeneous for union return type', () => {
		const { sourceFile, file } = sourceFromCode('export function maybe(): string | number { return 1; }');
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.output.heterogeneous).toBe(true);
	});

	test('collects returnSites for function with return statement', () => {
		const { sourceFile, file } = sourceFromCode('export function greet(): string { return "Hello, world!"; }');
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.output.returnSites).toHaveLength(1);
		expect(fn?.output.returnSites[0]?.value).toContain('Hello,');
		expect(fn?.output.returnSites[0]?.location.line).toBeGreaterThan(0);
	});

	test('void functions have no returnSites', () => {
		const { sourceFile, file } = sourceFromCode('export function noop(): void {}');
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.output.returnSites).toHaveLength(0);
	});
});

describe('collectFunctionSignatures() — class methods', () => {
	test('marks public method on non-exported class as non-exported', () => {
		const { sourceFile, file } = sourceFromCode(`
			class UserService {
				findById(id: number): User | undefined { return undefined; }
			}
		`);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.name).toBe('UserService.findById');
		expect(fn?.exported).toBe(false);
	});

	test('marks public method on exported class as exported and protected or #private as non-exported', () => {
		const { sourceFile, file } = sourceFromCode(`
			export class UserService {
				public findById(id: number): string { return String(id); }
				protected guard(): void {}
				#secret(): void {}
			}
		`);
		const fns = collectFunctionSignatures(sourceFile, file);
		expect(fns.find((f) => f.name === 'UserService.findById')?.exported).toBe(true);
		expect(fns.find((f) => f.name === 'UserService.guard')?.exported).toBe(false);
		expect(fns.find((f) => f.name === 'UserService.#secret')?.exported).toBe(false);
	});

	test('marks public method on default-exported class as exported', () => {
		const { sourceFile, file } = sourceFromCode(`
			export default class UserService {
				findById(id: number): string { return String(id); }
			}
		`);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.name).toBe('UserService.findById');
		expect(fn?.exported).toBe(true);
	});

	test('captures private class methods as non-exported', () => {
		const { sourceFile, file } = sourceFromCode(`
			export class UserService {
				private helper(): void {}
			}
		`);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.name).toBe('UserService.helper');
		expect(fn?.exported).toBe(false);
	});

	test('collects method parameters', () => {
		const { sourceFile, file } = sourceFromCode(`
			class UserService {
				findById(id: number): User | undefined { return undefined; }
			}
		`);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.input.parameters).toEqual([{ name: 'id', type: 'number', position: 0 }]);
	});

	test('collects method returnSites', () => {
		const { sourceFile, file } = sourceFromCode(`
			class UserService {
				findById(id: number): User | undefined { return this.users.find((u) => u.id === id); }
			}
		`);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.output.returnSites).toHaveLength(1);
	});
});

describe('collectFunctionSignatures() — arrow functions, async Promise, nested returns, and codeHash', () => {
	test('collects module-scope async arrow function, unwraps Promise union, and excludes nested callback returns', () => {
		const { sourceFile, file } = sourceFromCode(`
			interface User { id: string; }
			export const findUser = async (items: User[]): Promise<User | null> => {
				const mapped = items.map((item) => {
					return item.id;
				});
				if (mapped.length === 0) {
					return null;
				}
				return items[0] ?? null;
			};
		`);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.name).toBe('findUser');
		expect(fn?.exported).toBe(true);
		expect(fn?.output.heterogeneous).toBe(true);
		expect(fn?.output.returnSites.map((s) => s.value)).toEqual(['null', 'items[0] ?? null']);
	});

	test('collects module-scope function expression', () => {
		const { sourceFile, file } = sourceFromCode(`
			const load = function (id: string): string {
				return id;
			};
		`);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.name).toBe('load');
		expect(fn?.exported).toBe(false);
		expect(fn?.output.returnSites.map((s) => s.value)).toEqual(['id']);
	});

	test('keeps Promise<string> homogeneous', () => {
		const { sourceFile, file } = sourceFromCode(`
			export async function greet(): Promise<string> {
				return 'hi';
			}
		`);
		const [fn] = collectFunctionSignatures(sourceFile, file);
		expect(fn?.output.heterogeneous).toBe(false);
	});

	test('keeps codeHash stable across formatting and line shifts, and changes on code token changes', () => {
		const base = sourceFromCode('function findUser(id: string): string | null {\n\treturn null;\n}');
		const [baseFn] = collectFunctionSignatures(base.sourceFile, base.file);

		const reformatted = sourceFromCode('\n\nfunction   findUser(id: string): string | null {\n    return   null;\n}');
		const [reformattedFn] = collectFunctionSignatures(reformatted.sourceFile, reformatted.file);

		const changed = sourceFromCode('function findUser(id: string): string | undefined {\n\treturn undefined;\n}');
		const [changedFn] = collectFunctionSignatures(changed.sourceFile, changed.file);

		expect(baseFn?.codeHash).toMatch(/^[0-9a-f]{64}$/);
		expect(reformattedFn?.codeHash).toBe(baseFn?.codeHash);
		expect(changedFn?.codeHash).not.toBe(baseFn?.codeHash);
	});
});
