import { execFile } from 'node:child_process';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
	type Collector,
	defineCollector,
	type FactRegistry,
	type Logger,
	type PluginContext,
} from '@maat-tools/contracts';

export const GIT_COMMITS_CAPABILITY = 'gitCommits' as const;
export const GIT_FILE_CHANGES_CAPABILITY = 'gitFileChanges' as const;

export type GitCommit = {
	hash: string;
	author: string;
	authorEmail: string;
	date: string;
	subject: string;
};

export const GitFileStatus = {
	Added: 'A',
	Modified: 'M',
	Deleted: 'D',
	Renamed: 'R',
	Copied: 'C',
} as const;

export enum GitHumanReadableFileStatus {
	Added = 'Added',
	Modified = 'Modified',
	Deleted = 'Deleted',
	Renamed = 'Renamed',
	Copied = 'Copied',
}

export type GitFileStatus = (typeof GitFileStatus)[keyof typeof GitFileStatus];

export type GitFileChange = {
	hash: string;
	path: string;
	status: GitHumanReadableFileStatus;
	oldPath?: string;
};

declare module '@maat-tools/contracts' {
	interface FactRegistry {
		gitCommits: GitCommit[];
		gitFileChanges: GitFileChange[];
	}
}

const execFileAsync = promisify(execFile);

const FORMAT = 'COMMIT\x01%H\x01%aN\x01%aE\x01%aI\x01%s';
const VALID_STATUSES = new Set<string>(Object.values(GitFileStatus));

type GitInputBase = {
	repoPath?: string;
	allowShallow?: boolean;
};

export type GitInput =
	| (GitInputBase & { sinceDays: number; maxCommits?: number })
	| (GitInputBase & { sinceDays?: number; maxCommits: number });

export type GitCollectorOptions = GitInput & {
	rootDir: string;
	logger: Logger;
};

function assertPositiveInteger(params: { name: 'sinceDays' | 'maxCommits'; value: number | undefined }): void {
	if (params.value === undefined) {
		return;
	}

	if (!Number.isInteger(params.value) || params.value < 1) {
		throw new Error(`GitCollector: "${params.name}" must be a positive integer (>= 1), got: ${String(params.value)}`);
	}
}

function resolveValidatedRepoPath(params: { rootDir: string; repoPath?: string }): string {
	const resolvedRoot = resolve(params.rootDir);
	if (params.repoPath === undefined) {
		return resolvedRoot;
	}

	const resolvedRepo = resolve(resolvedRoot, params.repoPath);
	const rel = relative(resolvedRoot, resolvedRepo);
	if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error(`GitCollector: repoPath "${params.repoPath}" resolves outside rootDir "${resolvedRoot}"`);
	}

	return resolvedRepo;
}

function formatShallowFixHint(config: { sinceDays?: number; maxCommits?: number }): string {
	const hints: string[] = [];
	if (config.sinceDays !== undefined) {
		hints.push(
			`use "git fetch --shallow-since=\\"${config.sinceDays} days ago\\"" or set "fetch-depth: 0" with "filter: blob:none"`,
		);
	}
	if (config.maxCommits !== undefined) {
		hints.push(`set "fetch-depth: ${config.maxCommits}" or "fetch-depth: 0"`);
	}
	return `${hints.join('; or ')}, or set "allowShallow: true" to bypass this check.`;
}

function parseOldestCommitTimestampMs(output: string): number | undefined {
	const timestamps = output
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.map((line) => Date.parse(line))
		.filter((value) => Number.isFinite(value));

	if (timestamps.length === 0) {
		return undefined;
	}

	return Math.min(...timestamps);
}

async function checkShallowClone(params: {
	cwd: string;
	sinceDays: number | undefined;
	maxCommits: number | undefined;
	since: Date | undefined;
	logger: Logger;
}): Promise<void> {
	const { stdout: shallowStdout } = await execFileAsync('git', ['rev-parse', '--is-shallow-repository'], {
		cwd: params.cwd,
	});
	if (shallowStdout.trim() !== 'true') {
		return;
	}

	const { stdout: countStdout } = await execFileAsync('git', ['rev-list', '--count', 'HEAD'], {
		cwd: params.cwd,
	});
	const commitCount = Number.parseInt(countStdout.trim(), 10);

	if (commitCount <= 1) {
		const hint = formatShallowFixHint({ sinceDays: params.sinceDays, maxCommits: params.maxCommits });
		throw new Error(
			`GitCollector: repository is a shallow clone with only ${commitCount} commit(s); git history is truncated. To fix in CI, ${hint}`,
		);
	}

	let oldestCommitMs: number | undefined;
	if (params.since !== undefined) {
		const { stdout: oldestStdout } = await execFileAsync('git', ['log', '--max-parents=0', '--format=%aI', 'HEAD'], {
			cwd: params.cwd,
		});
		oldestCommitMs = parseOldestCommitTimestampMs(oldestStdout);
	}

	const sinceDaysTruncated =
		params.sinceDays !== undefined &&
		params.since !== undefined &&
		oldestCommitMs !== undefined &&
		oldestCommitMs > params.since.getTime();
	const maxCommitsTruncated = params.maxCommits !== undefined && commitCount < params.maxCommits;

	const truncations: string[] = [];
	if (sinceDaysTruncated && oldestCommitMs !== undefined && params.sinceDays !== undefined) {
		truncations.push(
			`oldest commit (${new Date(oldestCommitMs).toISOString()}) is newer than the configured sinceDays window (${params.sinceDays} days)`,
		);
	}
	if (maxCommitsTruncated && params.maxCommits !== undefined) {
		truncations.push(
			`repository has ${commitCount} commits, fewer than the configured maxCommits (${params.maxCommits})`,
		);
	}

	if (truncations.length === 0) {
		return;
	}

	const hint = formatShallowFixHint({
		sinceDays: sinceDaysTruncated ? params.sinceDays : undefined,
		maxCommits: maxCommitsTruncated ? params.maxCommits : undefined,
	});
	params.logger.warn(
		`GitCollector: shallow clone may truncate history — ${truncations.join('; ')}. To fix in CI, ${hint}`,
	);
}

export function convertGitFileStatus(status: string): GitHumanReadableFileStatus {
	const statuses = {
		A: GitHumanReadableFileStatus.Added,
		M: GitHumanReadableFileStatus.Modified,
		D: GitHumanReadableFileStatus.Deleted,
		R: GitHumanReadableFileStatus.Renamed,
		C: GitHumanReadableFileStatus.Copied,
	};

	return (
		statuses[status as keyof typeof statuses] ??
		(() => {
			throw new Error(`Unknown git file status: ${status}`);
		})()
	);
}

export function parseGitLog(output: string): { commits: GitCommit[]; fileChanges: GitFileChange[] } {
	const commits: GitCommit[] = [];
	const fileChanges: GitFileChange[] = [];
	let currentHash: string | null = null;

	for (const line of output.split('\n')) {
		if (line.startsWith('COMMIT\x01')) {
			const parts = line.split('\x01');
			const hash = parts[1];
			const author = parts[2];
			const authorEmail = parts[3];
			const date = parts[4];
			const subject = parts.slice(5).join('\x01');

			if (!hash || !author || !date) {
				currentHash = null;
				continue;
			}

			currentHash = hash;
			commits.push({ hash, author, authorEmail: authorEmail ?? '', date, subject });
			continue;
		}

		if (!currentHash || !line.trim()) {
			continue;
		}

		const parts = line.split('\t');
		const rawStatus = parts[0];
		if (!rawStatus) {
			continue;
		}

		const statusCode = rawStatus[0];
		if (!statusCode || !VALID_STATUSES.has(statusCode)) {
			continue;
		}

		const status = convertGitFileStatus(statusCode);
		if (status === GitHumanReadableFileStatus.Renamed || status === GitHumanReadableFileStatus.Copied) {
			const oldPath = parts[1];
			const newPath = parts[2];
			if (!oldPath || !newPath) {
				continue;
			}
			fileChanges.push({ hash: currentHash, path: newPath, status, oldPath });
			continue;
		}

		const path = parts[1];
		if (!path) {
			continue;
		}
		fileChanges.push({ hash: currentHash, path, status });
	}

	return { commits, fileChanges };
}

export class GitCollector implements Collector<'gitCommits' | 'gitFileChanges'> {
	public readonly id = 'maat-tools/git-collector@v1';
	public readonly provideFacts = [GIT_COMMITS_CAPABILITY, GIT_FILE_CHANGES_CAPABILITY] as const;

	private readonly cwd: string;
	private readonly sinceDays: number | undefined;
	private readonly maxCommits: number | undefined;
	private readonly allowShallow: boolean;
	private readonly logger: Logger;

	public constructor(options: GitCollectorOptions) {
		if (options.sinceDays === undefined && options.maxCommits === undefined) {
			throw new Error(
				'GitCollector: at least one of "sinceDays" or "maxCommits" must be provided as a positive integer (>= 1)',
			);
		}

		assertPositiveInteger({ name: 'sinceDays', value: options.sinceDays });
		assertPositiveInteger({ name: 'maxCommits', value: options.maxCommits });

		this.cwd = resolveValidatedRepoPath({ rootDir: options.rootDir, repoPath: options.repoPath });
		this.sinceDays = options.sinceDays;
		this.maxCommits = options.maxCommits;
		this.allowShallow = options.allowShallow ?? false;
		this.logger = options.logger;
	}

	public async collect(options?: {
		requiredFactKeys?: Set<keyof FactRegistry>;
	}): Promise<Pick<FactRegistry, 'gitCommits' | 'gitFileChanges'>> {
		const needsCommits = !options?.requiredFactKeys || options.requiredFactKeys.has(GIT_COMMITS_CAPABILITY);
		const needsFileChanges = !options?.requiredFactKeys || options.requiredFactKeys.has(GIT_FILE_CHANGES_CAPABILITY);

		if (!needsCommits && !needsFileChanges) {
			return { gitCommits: [], gitFileChanges: [] };
		}

		const since =
			this.sinceDays === undefined ? undefined : new Date(Date.now() - this.sinceDays * 24 * 60 * 60 * 1000);

		if (!this.allowShallow) {
			await checkShallowClone({
				cwd: this.cwd,
				sinceDays: this.sinceDays,
				maxCommits: this.maxCommits,
				since,
				logger: this.logger,
			});
		}

		const args = ['-c', 'core.quotepath=false', 'log', `--format=${FORMAT}`];
		if (needsFileChanges) {
			args.push('--name-status');
		}
		if (since !== undefined) {
			args.push(`--since=${since.toISOString()}`);
		}
		if (this.maxCommits !== undefined) {
			args.push(`--max-count=${this.maxCommits}`);
		}

		const { stdout } = await execFileAsync('git', args, {
			cwd: this.cwd,
			maxBuffer: 100 * 1024 * 1024,
		});

		const { commits, fileChanges } = parseGitLog(stdout);

		return {
			gitCommits: needsCommits ? commits : [],
			gitFileChanges: needsFileChanges ? fileChanges : [],
		};
	}
}

declare module '@maat-tools/contracts' {
	interface CollectorRegistry {
		'@maat-tools/collector-git': GitInput;
	}
}

export default defineCollector(
	(config: GitInput, context: PluginContext) =>
		new GitCollector({
			...config,
			rootDir: context.rootDir,
			logger: context.logger,
		}),
);
