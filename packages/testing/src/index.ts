export { makeCollector, makeEnricher, makeKernel, makeRule } from './doubles/kernel';
export { createTestLogger, type TestLogger } from './doubles/logger';
export type {} from './facts';
export { type CliResult, type RunCliOptions, runCli, stripAnsi } from './harness/cli';
export { ConsoleCapture } from './harness/console';
export { LedgerHarness } from './harness/ledger';
export { ExitCapture } from './harness/process';

export {
	scenarioBaselined,
	scenarioCandidate,
	scenarioObserved,
	scenarioResolved,
	scenarioRevoked,
} from './scenarios/index';
