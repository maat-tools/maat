import type { FindingState, Insight, InsightInput, InsightResult } from '@maat-tools/contracts';
import type { Ledger, MaatConfig } from '@maat-tools/core';
import type { Kernel } from '@maat-tools/kernel';
import type { StdoutPresenter } from '@maat-tools/utils';
import type { Command } from 'commander';

export abstract class MaatCommandBase {
	public constructor(
		protected cli: Command,
		protected config: MaatConfig,
		protected kernel: Kernel,
		protected insights: Insight[],
		protected presenter: StdoutPresenter,
		protected ledger: Ledger | null,
	) {}

	protected isLedgerProvided(): this is { ledger: Ledger } {
		return this.ledger !== null;
	}

	protected async runInsightsIfEnabled(input: InsightInput): Promise<InsightResult[]> {
		if (this.insights.length === 0) {
			return [];
		}

		const resultsByInsight = this.insights.map((insight) => {
			const findings = this.findingsForInsight(input.findings, insight);
			const fingerprints = new Set(findings.map((finding) => finding.fingerprint));
			const events = input.events.filter((event) => fingerprints.has(event.fingerprint));
			return insight.analyze({ findings, events });
		});

		return resultsByInsight.flat();
	}

	private findingsForInsight(findings: readonly FindingState[], insight: Insight): FindingState[] {
		return findings.filter((finding) =>
			insight.needRules.some((ruleId) => this.findingMatchesNeededRule(finding.ruleId, ruleId)),
		);
	}

	private findingMatchesNeededRule(findingRuleId: string, neededRuleId: string): boolean {
		return (
			findingRuleId === neededRuleId ||
			findingRuleId.startsWith(`${neededRuleId}:`) ||
			findingRuleId.startsWith(`${neededRuleId}@`)
		);
	}
}
