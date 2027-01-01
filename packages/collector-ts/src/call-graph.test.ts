import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { collectCallGraph } from './call-graph';

const WORKSPACE_ROOT = resolve(import.meta.dir, '../../..');
const FIXTURE_ROOT = resolve(WORKSPACE_ROOT, 'tests/fixtures/sample-project');
const ENTRY_FILES = [
	resolve(FIXTURE_ROOT, 'src/index.ts'),
	resolve(FIXTURE_ROOT, 'src/user.ts'),
	resolve(FIXTURE_ROOT, 'src/permissions.ts'),
	resolve(FIXTURE_ROOT, 'src/positional.ts'),
	resolve(FIXTURE_ROOT, 'src/remote.ts'),
];

describe('collectCallGraph()', () => {
	test('returns callGraph with expected structure', async () => {
		const callGraph = await collectCallGraph(ENTRY_FILES, WORKSPACE_ROOT, {});
		expect(Array.isArray(callGraph.nodes)).toBe(true);
		expect(Array.isArray(callGraph.edges)).toBe(true);
	});

	test('nodes have file-relative paths', async () => {
		const callGraph = await collectCallGraph(ENTRY_FILES, WORKSPACE_ROOT, {});
		expect(callGraph.nodes.length).toBeGreaterThan(0);
		for (const node of callGraph.nodes) {
			expect(node.file.startsWith('/')).toBe(false);
			expect(node.file).toStartWith('tests/fixtures/sample-project/');
			expect(node.id).toContain(':');
			expect(node.location.line).toBeGreaterThan(0);
		}
	});

	test('edges reference existing caller and callee nodes', async () => {
		const callGraph = await collectCallGraph(ENTRY_FILES, WORKSPACE_ROOT, {});
		const nodeIds = new Set(callGraph.nodes.map((n) => n.id));
		for (const edge of callGraph.edges) {
			expect(nodeIds.has(edge.callerId)).toBe(true);
			expect(nodeIds.has(edge.calleeId)).toBe(true);
			expect(edge.location.line).toBeGreaterThan(0);
		}
	});

	test('respects maxIndirections option', async () => {
		const callGraph = await collectCallGraph(ENTRY_FILES, WORKSPACE_ROOT, { maxIndirections: 1 });
		expect(Array.isArray(callGraph.nodes)).toBe(true);
		expect(Array.isArray(callGraph.edges)).toBe(true);
	});

	test('respects timeout option', async () => {
		const callGraph = await collectCallGraph(ENTRY_FILES, WORKSPACE_ROOT, { timeout: 30 });
		expect(Array.isArray(callGraph.nodes)).toBe(true);
		expect(Array.isArray(callGraph.edges)).toBe(true);
	});

	test('returns empty graph without running jelly when entryFiles is empty', async () => {
		const callGraph = await collectCallGraph([], WORKSPACE_ROOT, {});
		expect(callGraph).toEqual({ nodes: [], edges: [] });
	});

	test('propagates jelly stderr when timeout is invalid', async () => {
		await expect(collectCallGraph(ENTRY_FILES, WORKSPACE_ROOT, { timeout: 0 })).rejects.toThrow(
			/Call graph collection failed — jelly reported:/,
		);
	});

	test('emits 1-based columns matching node ids', async () => {
		const callGraph = await collectCallGraph(ENTRY_FILES, WORKSPACE_ROOT, {});
		expect(callGraph.nodes.length).toBeGreaterThan(0);
		expect(callGraph.edges.length).toBeGreaterThan(0);
		for (const node of callGraph.nodes) {
			expect(node.location.column).toBeGreaterThanOrEqual(1);
			expect(node.id).toBe(`${node.file}:${node.location.line}:${node.location.column}`);
		}
		for (const edge of callGraph.edges) {
			expect(edge.location.column).toBeGreaterThanOrEqual(1);
		}
	});

	test('supports concurrent runs without temp file collisions', async () => {
		const [first, second] = await Promise.all([
			collectCallGraph(ENTRY_FILES, WORKSPACE_ROOT, { timeout: 30 }),
			collectCallGraph(ENTRY_FILES, WORKSPACE_ROOT, { timeout: 30 }),
		]);
		expect(first.nodes).toEqual(second.nodes);
		expect(first.edges).toEqual(second.edges);
	});
});
