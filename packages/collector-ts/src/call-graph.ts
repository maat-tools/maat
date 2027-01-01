import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { Logger } from '@maat-tools/contracts';
import type { CallEdge, CallGraph, CallNode } from '@maat-tools/vocabulary';
import { execa } from 'execa';
import { toProjectRelativePath } from './dependencies';
import { createLocation } from './utils';

export async function collectCallGraph(
	entryFiles: string[],
	projectRoot: string,
	options: { maxIndirections?: number; timeout?: number; logger: Logger },
): Promise<CallGraph> {
	if (entryFiles.length === 0) {
		options.logger.warn('TSCollector: no entry files matched for callGraph; returning an empty call graph.');
		return { nodes: [], edges: [] };
	}

	const tmpFile = resolve(tmpdir(), `maat-cg-${randomUUID()}.json`);

	const jellyArgs = [
		'--basedir',
		projectRoot,
		'--ignore-dependencies',
		'-j',
		tmpFile,
		'--no-print-progress',
		...entryFiles,
	];

	if (options.maxIndirections !== undefined) {
		jellyArgs.push('--max-indirections', String(options.maxIndirections));
	}

	if (options.timeout !== undefined) {
		jellyArgs.push('--timeout', String(options.timeout));
	}

	const jellyScript = resolveJellyScript();

	try {
		await execa(process.execPath, [jellyScript, ...jellyArgs], {
			cwd: projectRoot,
			stdio: 'pipe',
		});

		const raw = JSON.parse(await readFile(tmpFile, 'utf-8'));
		await unlink(tmpFile);

		return mapJellyToMaat(raw, projectRoot);
	} catch (error) {
		try {
			await unlink(tmpFile);
		} catch {
			// Ignore cleanup errors
		}

		throw toCallGraphError(error);
	}
}

function toCallGraphError(error: unknown): Error {
	if (typeof error === 'object' && error !== null && 'stderr' in error) {
		const stderr = String((error as { stderr: unknown }).stderr ?? '').trim();
		if (stderr.length > 0) {
			return new Error(`Call graph collection failed — jelly reported:\n${stderr}`, { cause: error });
		}
	}

	return error instanceof Error ? error : new Error(String(error));
}

type JellyRange = {
	fileIndex: number;
	startLine: number;
	startCol: number;
	endLine: number;
	endCol: number;
};

function parseJellyRange(loc: string): JellyRange | null {
	const parts = loc.split(':');
	if (parts.length < 5) {
		return null;
	}

	const [fileIndexStr, startLineStr, startColStr, endLineStr, endColStr] = parts;

	if (startLineStr === '?' || startColStr === '?') {
		return null;
	}

	return {
		fileIndex: Number(fileIndexStr),
		startLine: Number(startLineStr),
		startCol: Number(startColStr),
		endLine: endLineStr === '?' ? Number(startLineStr) : Number(endLineStr),
		endCol: endColStr === '?' ? Number(startColStr) : Number(endColStr),
	};
}

function findEnclosingFunctionId(
	callRange: JellyRange,
	functionData: Map<number, { id: string; range: JellyRange }>,
): string | null {
	let bestId: string | null = null;
	let bestSize = Infinity;

	for (const { id, range } of functionData.values()) {
		if (range.fileIndex !== callRange.fileIndex) {
			continue;
		}
		if (callRange.startLine < range.startLine || callRange.startLine > range.endLine) {
			continue;
		}
		if (callRange.startLine === range.startLine && callRange.startCol < range.startCol) {
			continue;
		}
		if (callRange.startLine === range.endLine && callRange.startCol > range.endCol) {
			continue;
		}

		const size = (range.endLine - range.startLine) * 100_000 + (range.endCol - range.startCol);
		if (size < bestSize) {
			bestSize = size;
			bestId = id;
		}
	}

	return bestId;
}

function resolveJellyScript(): string {
	try {
		return require.resolve('@cs-au-dk/jelly/lib/main.js');
	} catch (error) {
		throw new Error(
			'Call graph collection requires @cs-au-dk/jelly, which ships with @maat-tools/collector-ts but could not be resolved. ' +
				'Reinstall your dependencies. If you use Yarn Plug-n-Play, set `nodeLinker: node-modules` — jelly is executed as a subprocess and cannot run from a zip archive.',
			{ cause: error },
		);
	}
}

function mapJellyToMaat(
	jellyCg: {
		files: string[];
		functions: Record<number, string>;
		calls: Record<number, string>;
		call2fun: Array<[number, number]>;
	},
	projectRoot: string,
): CallGraph {
	const nodes: CallNode[] = [];
	const edges: CallEdge[] = [];
	const files = jellyCg.files.map((f) => toProjectRelativePath(projectRoot, resolve(projectRoot, f)));

	const functionData = new Map<number, { id: string; range: JellyRange }>();

	for (const [indexStr, locStr] of Object.entries(jellyCg.functions)) {
		const index = Number(indexStr);
		const range = parseJellyRange(locStr);
		if (!range) {
			continue;
		}

		const isModuleLevel = range.startLine === 1 && range.startCol === 1;
		if (isModuleLevel) {
			continue;
		}

		const file = files[range.fileIndex];
		if (!file) {
			continue;
		}

		const line = range.startLine;
		const column = range.startCol;
		const id = `${file}:${line}:${column}`;
		functionData.set(index, { id, range });

		nodes.push({
			id,
			file,
			name: `function_${index}`,
			kind: 'function',
			location: createLocation({ file, line, column }),
		});
	}

	for (const [callSiteIdx, calleeFunctionIdx] of jellyCg.call2fun ?? []) {
		const calleeId = functionData.get(calleeFunctionIdx)?.id;
		if (!calleeId) {
			continue;
		}

		const callLocStr = jellyCg.calls[callSiteIdx];
		if (!callLocStr) {
			continue;
		}

		const callRange = parseJellyRange(callLocStr);
		if (!callRange) {
			continue;
		}

		const callFile = files[callRange.fileIndex];
		if (!callFile) {
			continue;
		}

		const callerId = findEnclosingFunctionId(callRange, functionData);
		if (!callerId) {
			continue;
		}

		edges.push({
			callerId,
			calleeId,
			location: createLocation({
				file: callFile,
				line: callRange.startLine,
				column: callRange.startCol,
			}),
		});
	}

	return { nodes, edges };
}
