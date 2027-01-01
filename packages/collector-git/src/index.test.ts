import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LOGGER_BRAND, type Logger, type PluginContext } from '@maat-tools/contracts';
import collectorFactory, {
	convertGitFileStatus,
	GIT_COMMITS_CAPABILITY,
	GIT_FILE_CHANGES_CAPABILITY,
	GitCollector,
	GitHumanReadableFileStatus,
	type GitInput,
	parseGitLog,
} from './index';

const SEP = '\x01';
const DAY_MS = 24 * 60 * 60 * 1000;
const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeTestLogger(): Logger & { readonly warnings: string[] } {
	const warnings: string[] = [];
	return {
		[LOGGER_BRAND]: true,
		warnings,
		warn(message: string): void {
			warnings.push(message);
		},
	};
}

function makePluginContext(rootDir: string): { context: PluginContext; warnings: string[] } {
	const logger = makeTestLogger();
	return {
		context: { rootDir, logger },
		warnings: logger.warnings,
	};
}

function commitLine(hash: string, author: string, email: string, date: string, subject: string): string {
	return `COMMIT${SEP}${hash}${SEP}${author}${SEP}${email}${SEP}${date}${SEP}${subject}`;
}

function runGit(cwd: string, args: string[], env?: Record<string, string>): string {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf8',
		env: env ? { ...process.env, ...env } : process.env,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

function createRepoWithCommits(daysAgoList: number[]): string {
	const repoDir = makeTempDir('maat-git-origin-');
	runGit(repoDir, ['init', '-b', 'main']);
	runGit(repoDir, ['config', 'user.name', 'Test User']);
	runGit(repoDir, ['config', 'user.email', 'test@example.com']);
	runGit(repoDir, ['config', 'commit.gpgsign', 'false']);

	const now = Date.now();
	for (const [index, daysAgo] of daysAgoList.entries()) {
		const date = new Date(now - daysAgo * DAY_MS).toISOString();
		const filename = `file-${index}.txt`;
		writeFileSync(join(repoDir, filename), `content ${index}\n`, 'utf8');
		runGit(repoDir, ['add', filename]);
		runGit(repoDir, ['commit', '-m', `Commit ${index}`], {
			GIT_AUTHOR_DATE: date,
			GIT_COMMITTER_DATE: date,
		});
	}

	return repoDir;
}

function createShallowClone(originDir: string, depth: number): string {
	const cloneDir = makeTempDir('maat-git-shallow-');
	runGit(tmpdir(), ['clone', '--depth', String(depth), pathToFileURL(originDir).href, cloneDir]);
	return cloneDir;
}

function createGitArgShim(): { binDir: string; logFile: string } {
	const binDir = makeTempDir('maat-git-shim-');
	const logFile = join(binDir, 'git-args.log');
	const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
	const shimPath = join(binDir, 'git');
	const script = `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`;
	writeFileSync(shimPath, script, 'utf8');
	chmodSync(shimPath, 0o755);
	return { binDir, logFile };
}

describe('parseGitLog()', () => {
	test('empty output returns empty result', () => {
		const result = parseGitLog('');
		expect(result.commits).toHaveLength(0);
		expect(result.fileChanges).toHaveLength(0);
	});

	test('single commit with added and modified files', () => {
		const output = [
			commitLine('abc123', 'Alice', 'alice@example.com', '2024-01-01T10:00:00+00:00', 'Add feature'),
			'',
			'A\tsrc/new.ts',
			'M\tsrc/existing.ts',
		].join('\n');

		const { commits, fileChanges } = parseGitLog(output);
		expect(commits).toHaveLength(1);
		expect(commits[0]).toMatchObject({
			hash: 'abc123',
			author: 'Alice',
			authorEmail: 'alice@example.com',
			subject: 'Add feature',
		});
		expect(fileChanges).toHaveLength(2);
		expect(fileChanges[0]).toMatchObject({
			hash: 'abc123',
			path: 'src/new.ts',
			status: GitHumanReadableFileStatus.Added,
		});
		expect(fileChanges[1]).toMatchObject({
			hash: 'abc123',
			path: 'src/existing.ts',
			status: GitHumanReadableFileStatus.Modified,
		});
	});

	test('deleted file', () => {
		const output = [
			commitLine('def456', 'Bob', 'bob@example.com', '2024-01-02T10:00:00+00:00', 'Remove old file'),
			'',
			'D\tsrc/old.ts',
		].join('\n');

		const { fileChanges } = parseGitLog(output);
		expect(fileChanges[0]).toMatchObject({
			hash: 'def456',
			path: 'src/old.ts',
			status: GitHumanReadableFileStatus.Deleted,
		});
	});

	test('renamed file carries oldPath', () => {
		const output = [
			commitLine('ghi789', 'Carol', 'carol@example.com', '2024-01-03T10:00:00+00:00', 'Rename login to signin'),
			'',
			'R90\tsrc/login.ts\tsrc/signin.ts',
		].join('\n');

		const { fileChanges } = parseGitLog(output);
		expect(fileChanges[0]).toMatchObject({
			hash: 'ghi789',
			path: 'src/signin.ts',
			status: GitHumanReadableFileStatus.Renamed,
			oldPath: 'src/login.ts',
		});
	});

	test('multiple commits', () => {
		const output = [
			commitLine('aaa', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', 'First'),
			'',
			'M\tsrc/a.ts',
			'',
			commitLine('bbb', 'Bob', 'b@example.com', '2024-01-02T10:00:00+00:00', 'Second'),
			'',
			'A\tsrc/b.ts',
		].join('\n');

		const { commits, fileChanges } = parseGitLog(output);
		expect(commits).toHaveLength(2);
		expect(fileChanges).toHaveLength(2);
		expect(fileChanges[0]?.hash).toBe('aaa');
		expect(fileChanges[1]?.hash).toBe('bbb');
	});

	test('subject containing the separator character is preserved', () => {
		const output = [
			commitLine('zzz', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', `Fix${SEP}weird subject`),
		].join('\n');
		const { commits } = parseGitLog(output);
		expect(commits[0]?.subject).toBe(`Fix${SEP}weird subject`);
	});

	test('lines with unknown status codes are ignored', () => {
		const output = [
			commitLine('abc', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', 'Commit'),
			'',
			'X\tsrc/file.ts',
			'M\tsrc/real.ts',
		].join('\n');

		const { fileChanges } = parseGitLog(output);
		expect(fileChanges).toHaveLength(1);
		expect(fileChanges[0]?.path).toBe('src/real.ts');
	});

	test('copied file carries oldPath', () => {
		const output = [
			commitLine('jkl012', 'Dave', 'dave@example.com', '2024-01-04T10:00:00+00:00', 'Copy config'),
			'',
			'C85\tconfig/base.json\tconfig/override.json',
		].join('\n');

		const { fileChanges } = parseGitLog(output);
		expect(fileChanges).toHaveLength(1);
		expect(fileChanges[0]).toMatchObject({
			hash: 'jkl012',
			path: 'config/override.json',
			status: GitHumanReadableFileStatus.Copied,
			oldPath: 'config/base.json',
		});
	});

	test('commit with no file changes', () => {
		const output = [
			commitLine('nochanges', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', 'Empty commit'),
		].join('\n');

		const { commits, fileChanges } = parseGitLog(output);
		expect(commits).toHaveLength(1);
		expect(fileChanges).toHaveLength(0);
	});

	test('trailing and leading blank lines are ignored', () => {
		const output = [
			'',
			'',
			commitLine('trim', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', 'Trim test'),
			'',
			'A\tsrc/file.ts',
			'',
			'',
		].join('\n');

		const { commits, fileChanges } = parseGitLog(output);
		expect(commits).toHaveLength(1);
		expect(fileChanges).toHaveLength(1);
	});

	test('file changes before any commit line are ignored', () => {
		const output = [
			'A\tsrc/orphan.ts',
			'',
			commitLine('first', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', 'First'),
		].join('\n');

		const { commits, fileChanges } = parseGitLog(output);
		expect(commits).toHaveLength(1);
		expect(fileChanges).toHaveLength(0);
	});

	test('incomplete commit line is skipped', () => {
		const output = [
			`COMMIT${SEP}${SEP}Alice${SEP}a@example.com${SEP}2024-01-01T10:00:00+00:00${SEP}Missing hash`,
			'',
			'A\tsrc/file.ts',
		].join('\n');

		const { commits, fileChanges } = parseGitLog(output);
		expect(commits).toHaveLength(0);
		expect(fileChanges).toHaveLength(0);
	});

	test('keeps commit with empty authorEmail and attaches its file changes', () => {
		const output = [
			commitLine('empty-email', 'Bot', '', '2024-01-05T10:00:00+00:00', 'Automated commit'),
			'',
			'M\tsrc/bot.ts',
		].join('\n');

		const { commits, fileChanges } = parseGitLog(output);
		expect(commits).toHaveLength(1);
		expect(commits[0]).toMatchObject({
			hash: 'empty-email',
			author: 'Bot',
			authorEmail: '',
			subject: 'Automated commit',
		});
		expect(fileChanges).toEqual([
			{
				hash: 'empty-email',
				path: 'src/bot.ts',
				status: GitHumanReadableFileStatus.Modified,
			},
		]);
	});

	test('clears currentHash when a commit line misses hash, author, or date', () => {
		const cases = [
			commitLine('', 'Bob', 'b@example.com', '2024-01-02T10:00:00+00:00', 'Missing hash'),
			commitLine('bbb', '', 'b@example.com', '2024-01-02T10:00:00+00:00', 'Missing author'),
			commitLine('bbb', 'Bob', 'b@example.com', '', 'Missing date'),
		];

		for (const badLine of cases) {
			const output = [
				commitLine('aaa', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', 'Valid'),
				'',
				'M\tsrc/valid.ts',
				'',
				badLine,
				'',
				'A\tsrc/orphan.ts',
			].join('\n');

			const { commits, fileChanges } = parseGitLog(output);
			expect(commits).toHaveLength(1);
			expect(fileChanges).toEqual([
				{
					hash: 'aaa',
					path: 'src/valid.ts',
					status: GitHumanReadableFileStatus.Modified,
				},
			]);
		}
	});

	test('file line without tab separator is ignored', () => {
		const output = [
			commitLine('abc', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', 'Bad line'),
			'',
			'Msrc/missing-tab.ts',
		].join('\n');

		const { fileChanges } = parseGitLog(output);
		expect(fileChanges).toHaveLength(0);
	});

	test('renamed line missing paths is ignored', () => {
		const output = [
			commitLine('abc', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', 'Incomplete rename'),
			'',
			'R100\tsrc/only-old.ts',
		].join('\n');

		const { fileChanges } = parseGitLog(output);
		expect(fileChanges).toHaveLength(0);
	});

	test('empty subject is preserved', () => {
		const output = [commitLine('empty', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', '')].join('\n');

		const { commits } = parseGitLog(output);
		expect(commits[0]?.subject).toBe('');
	});

	test('multiple separators in subject are preserved', () => {
		const output = [commitLine('multi', 'Alice', 'a@example.com', '2024-01-01T10:00:00+00:00', `a${SEP}b${SEP}c`)].join(
			'\n',
		);

		const { commits } = parseGitLog(output);
		expect(commits[0]?.subject).toBe(`a${SEP}b${SEP}c`);
	});
});

describe('convertGitFileStatus()', () => {
	test('maps every known status code', () => {
		expect(convertGitFileStatus('A')).toBe(GitHumanReadableFileStatus.Added);
		expect(convertGitFileStatus('M')).toBe(GitHumanReadableFileStatus.Modified);
		expect(convertGitFileStatus('D')).toBe(GitHumanReadableFileStatus.Deleted);
		expect(convertGitFileStatus('R')).toBe(GitHumanReadableFileStatus.Renamed);
		expect(convertGitFileStatus('C')).toBe(GitHumanReadableFileStatus.Copied);
	});

	test('throws on unknown status code', () => {
		expect(() => convertGitFileStatus('X')).toThrow('Unknown git file status: X');
	});
});

describe('GitCollector constructor validation', () => {
	test('throws when neither sinceDays nor maxCommits is provided', () => {
		const logger = makeTestLogger();
		const invalidInput = {} as GitInput;

		expect(() => new GitCollector({ ...invalidInput, rootDir: process.cwd(), logger })).toThrow(
			/sinceDays.*maxCommits/i,
		);
	});

	test('throws when default factory receives undefined config from bare string registration', () => {
		const { context } = makePluginContext(process.cwd());
		const bareConfig = undefined as unknown as GitInput;

		expect(() => collectorFactory(bareConfig, context)).toThrow(/sinceDays.*maxCommits/i);
	});

	test('rejects non-integer or non-positive sinceDays and maxCommits', () => {
		const logger = makeTestLogger();
		const invalidValues = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];

		for (const value of invalidValues) {
			expect(() => new GitCollector({ sinceDays: value, rootDir: process.cwd(), logger })).toThrow(/sinceDays/i);
			expect(() => new GitCollector({ maxCommits: value, rootDir: process.cwd(), logger })).toThrow(/maxCommits/i);
		}
	});

	test('rejects repoPath resolving outside rootDir', () => {
		const rootDir = makeTempDir('maat-git-root-');
		const outsideDir = resolve(rootDir, '..');
		const logger = makeTestLogger();

		expect(() => new GitCollector({ sinceDays: 30, repoPath: '..', rootDir, logger })).toThrow(/outside/i);
		expect(() => new GitCollector({ sinceDays: 30, repoPath: '../sibling', rootDir, logger })).toThrow(/outside/i);
		expect(() => new GitCollector({ sinceDays: 30, repoPath: outsideDir, rootDir, logger })).toThrow(/outside/i);
	});

	test('accepts repoPath resolving to rootDir or a subdirectory inside rootDir', () => {
		const rootDir = makeTempDir('maat-git-root-');
		const subDir = join(rootDir, 'packages', 'app');
		const dotDotPrefixedDir = join(rootDir, '..repo');
		mkdirSync(subDir, { recursive: true });
		mkdirSync(dotDotPrefixedDir, { recursive: true });
		const logger = makeTestLogger();

		expect(() => new GitCollector({ sinceDays: 30, rootDir, logger })).not.toThrow();
		expect(() => new GitCollector({ maxCommits: 5, repoPath: '.', rootDir, logger })).not.toThrow();
		expect(
			() => new GitCollector({ sinceDays: 30, maxCommits: 5, repoPath: 'packages/app', rootDir, logger }),
		).not.toThrow();
		expect(() => new GitCollector({ sinceDays: 30, repoPath: '..repo', rootDir, logger })).not.toThrow();
	});
});

describe('GitCollector.collect() — shallow clone protection', () => {
	test('throws clear error on shallow clone with 1 commit for sinceDays', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 1);
		const logger = makeTestLogger();
		const collector = new GitCollector({ sinceDays: 90, rootDir: shallowDir, logger });

		await expect(collector.collect()).rejects.toThrow(/shallow.*1 commit.*--shallow-since.*90 days ago.*allowShallow/i);
		expect(logger.warnings).toHaveLength(0);
	});

	test('throws clear error on shallow clone with 1 commit for maxCommits', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 1);
		const logger = makeTestLogger();
		const collector = new GitCollector({ maxCommits: 10, rootDir: shallowDir, logger });

		await expect(collector.collect()).rejects.toThrow(/shallow.*1 commit.*fetch-depth: 10.*allowShallow/i);
		expect(logger.warnings).toHaveLength(0);
	});

	test('succeeds without error or warning on 1-commit shallow clone when allowShallow is true', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 1);
		const logger = makeTestLogger();
		const collector = new GitCollector({ sinceDays: 90, allowShallow: true, rootDir: shallowDir, logger });

		const facts = await collector.collect();
		expect(facts.gitCommits).toHaveLength(1);
		expect(logger.warnings).toHaveLength(0);
	});

	test('skips shallow check when no git fact is required', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 1);
		const logger = makeTestLogger();
		const collector = new GitCollector({ sinceDays: 90, rootDir: shallowDir, logger });

		const facts = await collector.collect({ requiredFactKeys: new Set() });
		expect(facts.gitCommits).toHaveLength(0);
		expect(facts.gitFileChanges).toHaveLength(0);
		expect(logger.warnings).toHaveLength(0);
	});

	test('warns when multi-commit shallow clone cuts sinceDays', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 2);
		const logger = makeTestLogger();
		const collector = new GitCollector({ sinceDays: 90, rootDir: shallowDir, logger });

		const facts = await collector.collect();
		expect(facts.gitCommits).toHaveLength(2);
		expect(logger.warnings).toHaveLength(1);
		expect(logger.warnings[0]).toMatch(/sinceDays.*--shallow-since.*90 days ago.*allowShallow/i);
	});

	test('warns when multi-commit shallow clone cuts maxCommits', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 2);
		const logger = makeTestLogger();
		const collector = new GitCollector({ maxCommits: 10, rootDir: shallowDir, logger });

		const facts = await collector.collect();
		expect(facts.gitCommits).toHaveLength(2);
		expect(logger.warnings).toHaveLength(1);
		expect(logger.warnings[0]).toMatch(/maxCommits.*fetch-depth: 10.*allowShallow/i);
	});

	test('warns when both limits are set and only maxCommits is cut', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 2);
		const logger = makeTestLogger();
		const collector = new GitCollector({ sinceDays: 5, maxCommits: 10, rootDir: shallowDir, logger });

		const facts = await collector.collect();
		expect(facts.gitCommits).toHaveLength(1);
		expect(logger.warnings).toHaveLength(1);
		expect(logger.warnings[0]).toMatch(/maxCommits/i);
		expect(logger.warnings[0]).not.toMatch(/sinceDays/i);
	});

	test('warns when both limits are set and only sinceDays is cut', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 2);
		const logger = makeTestLogger();
		const collector = new GitCollector({ sinceDays: 90, maxCommits: 2, rootDir: shallowDir, logger });

		const facts = await collector.collect();
		expect(facts.gitCommits).toHaveLength(2);
		expect(logger.warnings).toHaveLength(1);
		expect(logger.warnings[0]).toMatch(/sinceDays/i);
		expect(logger.warnings[0]).not.toMatch(/maxCommits/i);
	});

	test('does not warn when multi-commit shallow clone covers all configured limits', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 2);
		const logger = makeTestLogger();
		const collector = new GitCollector({ sinceDays: 5, maxCommits: 2, rootDir: shallowDir, logger });

		const facts = await collector.collect();
		expect(facts.gitCommits).toHaveLength(1);
		expect(logger.warnings).toHaveLength(0);
	});

	test('does not warn on multi-commit shallow clone when allowShallow is true', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 2);
		const logger = makeTestLogger();
		const collector = new GitCollector({
			sinceDays: 90,
			maxCommits: 10,
			allowShallow: true,
			rootDir: shallowDir,
			logger,
		});

		const facts = await collector.collect();
		expect(facts.gitCommits).toHaveLength(2);
		expect(logger.warnings).toHaveLength(0);
	});

	test('does not warn on non-shallow repository', async () => {
		const repoDir = createRepoWithCommits([10, 1]);
		const logger = makeTestLogger();
		const collector = new GitCollector({ sinceDays: 90, maxCommits: 100, rootDir: repoDir, logger });

		const facts = await collector.collect();
		expect(facts.gitCommits).toHaveLength(2);
		expect(logger.warnings).toHaveLength(0);
	});

	test('default factory forwards context.rootDir and context.logger', async () => {
		const originDir = createRepoWithCommits([120, 60, 10, 1]);
		const shallowDir = createShallowClone(originDir, 2);
		const { context, warnings } = makePluginContext(shallowDir);
		const collector = collectorFactory({ sinceDays: 90 }, context);

		const facts = await collector.collect();
		expect(facts.gitCommits).toHaveLength(2);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/sinceDays/i);
	});
});

describe('GitCollector.collect() — smart fact selection via requiredFactKeys', () => {
	function requiredKeys(...keys: ('gitCommits' | 'gitFileChanges')[]): Set<'gitCommits' | 'gitFileChanges'> {
		return new Set(keys);
	}

	test('returns empty arrays when neither git fact is required', async () => {
		const repoDir = createRepoWithCommits([2, 1]);
		const logger = makeTestLogger();
		const collector = new GitCollector({ maxCommits: 5, rootDir: repoDir, logger });
		const facts = await collector.collect({ requiredFactKeys: requiredKeys() });

		expect(facts.gitCommits).toHaveLength(0);
		expect(facts.gitFileChanges).toHaveLength(0);
	});

	test('returns commits when gitCommits is required', async () => {
		const repoDir = createRepoWithCommits([2, 1]);
		const logger = makeTestLogger();
		const collector = new GitCollector({ maxCommits: 5, rootDir: repoDir, logger });
		const facts = await collector.collect({ requiredFactKeys: requiredKeys(GIT_COMMITS_CAPABILITY) });

		expect(facts.gitCommits.length).toBeGreaterThan(0);
		expect(facts.gitFileChanges).toHaveLength(0);
	});

	test('returns file changes when gitFileChanges is required', async () => {
		const repoDir = createRepoWithCommits([2, 1]);
		const logger = makeTestLogger();
		const collector = new GitCollector({ maxCommits: 5, rootDir: repoDir, logger });
		const facts = await collector.collect({ requiredFactKeys: requiredKeys(GIT_FILE_CHANGES_CAPABILITY) });

		expect(facts.gitCommits).toHaveLength(0);
		expect(facts.gitFileChanges.length).toBeGreaterThan(0);
	});

	test('returns both facts when both are required', async () => {
		const repoDir = createRepoWithCommits([2, 1]);
		const logger = makeTestLogger();
		const collector = new GitCollector({ maxCommits: 5, rootDir: repoDir, logger });
		const facts = await collector.collect({
			requiredFactKeys: requiredKeys(GIT_COMMITS_CAPABILITY, GIT_FILE_CHANGES_CAPABILITY),
		});

		expect(facts.gitCommits.length).toBeGreaterThan(0);
		expect(facts.gitFileChanges.length).toBeGreaterThan(0);
	});

	test('returns both facts when requiredFactKeys is omitted', async () => {
		const repoDir = createRepoWithCommits([2, 1]);
		const logger = makeTestLogger();
		const collector = new GitCollector({ maxCommits: 5, rootDir: repoDir, logger });
		const facts = await collector.collect();

		expect(facts.gitCommits.length).toBeGreaterThan(0);
		expect(facts.gitFileChanges.length).toBeGreaterThan(0);
	});

	test('passes --name-status only when gitFileChanges is requested', async () => {
		const repoDir = createRepoWithCommits([2, 1]);
		const { binDir, logFile } = createGitArgShim();
		const originalPath = process.env.PATH ?? '';
		const logger = makeTestLogger();
		const collector = new GitCollector({ maxCommits: 5, rootDir: repoDir, logger });

		try {
			process.env.PATH = `${binDir}:${originalPath}`;
			await collector.collect({ requiredFactKeys: requiredKeys(GIT_COMMITS_CAPABILITY) });
			const commitsOnlyCalls = readFileSync(logFile, 'utf8')
				.trim()
				.split('\n')
				.filter((line) => line.includes(' log '));
			expect(commitsOnlyCalls.length).toBeGreaterThan(0);
			expect(commitsOnlyCalls.some((line) => line.includes('--name-status'))).toBe(false);

			writeFileSync(logFile, '', 'utf8');
			await collector.collect({ requiredFactKeys: requiredKeys(GIT_FILE_CHANGES_CAPABILITY) });
			const fileChangesCalls = readFileSync(logFile, 'utf8')
				.trim()
				.split('\n')
				.filter((line) => line.includes(' log '));
			expect(fileChangesCalls.length).toBeGreaterThan(0);
			expect(fileChangesCalls.some((line) => line.includes('--name-status'))).toBe(true);
		} finally {
			process.env.PATH = originalPath;
		}
	});
});
