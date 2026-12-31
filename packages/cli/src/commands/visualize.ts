import { type Finding, type FindingState, FindingStatus } from '@maat-tools/contracts';
import type { MaatCommand } from '.';
import { MaatCommandBase } from './base';

type VisualizeOptions = {
	filter?: string;
	insights?: boolean;
	json?: boolean;
};

type Group = 'resolved' | 'observed' | 'baselined' | 'candidate' | 'revoked';

const DEFAULT_GROUP_ORDER: Group[] = ['observed', 'baselined', 'resolved', 'candidate', 'revoked'];

function classify(record: FindingState): Group {
	if (record.type === FindingStatus.RESOLVED) {
		return 'resolved';
	}
	if (record.type === FindingStatus.BASELINED) {
		return 'baselined';
	}
	if (record.type === FindingStatus.CANDIDATE) {
		return 'candidate';
	}
	if (record.type === FindingStatus.REVOKED) {
		return 'revoked';
	}

	return 'observed';
}

function toFinding(record: FindingState): Finding {
	const base = {
		ruleId: record.ruleId,
		instanceId: record.instanceId,
		message: record.message,
		fingerprint: record.fingerprint,
		artifacts: [...record.artifacts],
	};
	if (record.type === FindingStatus.CANDIDATE && record.requiresVerification) {
		return {
			...base,
			requiresVerification: true,
			codeHash: record.codeHash,
		};
	}
	return base;
}

export class Visualize extends MaatCommandBase implements MaatCommand {
	public register(): void {
		this.cli
			.command('visualize')
			.description('Display the current state of findings and insights from the ledger')
			.option('--filter <states>', 'Comma-separated groups to show: observed, baselined, resolved, candidate, revoked')
			.option('--insights', 'Run insights against the current ledger state')
			.option('--json', 'Output as JSON')
			.action((options: VisualizeOptions) => this.action(options));
	}

	private async action({ filter, insights, json }: VisualizeOptions = {}) {
		if (!this.isLedgerProvided()) {
			this.presenter.error('No ledger configured. Cannot visualize without a ledger.\n');
			process.exit(1);
		}

		const allFindingsState = await this.ledger.getAllFindingsState();

		if (filter) {
			filter.split(',').forEach((group) => {
				if (!DEFAULT_GROUP_ORDER.includes(group.trim() as Group)) {
					this.presenter.error(`Invalid group "${group.trim()}". Valid groups are: ${DEFAULT_GROUP_ORDER.join(', ')}.`);
					process.exit(1);
				}
			});
		}

		const activeGroups: Set<Group> = filter
			? new Set(filter.split(',').map((s) => s.trim() as Group))
			: new Set(DEFAULT_GROUP_ORDER);

		const groupedFindings = new Map<Group, FindingState[]>();
		for (const finding of allFindingsState) {
			const group = classify(finding);
			if (!activeGroups.has(group)) {
				continue;
			}

			let bucket = groupedFindings.get(group);
			if (!bucket) {
				bucket = [];
				groupedFindings.set(group, bucket);
			}
			bucket.push(finding);
		}

		if (json) {
			const out = {
				findings: Object.fromEntries(groupedFindings),
				...(insights && this.insights.length > 0
					? {
							insights: await this.runInsightsIfEnabled({
								findings: allFindingsState,
								events: await this.ledger.getAllEvents(),
							}),
						}
					: {}),
			};

			this.presenter.json(out);

			return;
		}

		const onlyGroupsWithFindings = Array.from(groupedFindings.entries()).filter(([_, records]) => records.length > 0);
		if (onlyGroupsWithFindings.length === 0 && (!insights || this.insights.length === 0)) {
			this.presenter.log('No findings in the ledger.');
			return;
		}

		for (const [group, records] of onlyGroupsWithFindings) {
			const heading = `${group.toUpperCase()} (${records.length})`;
			this.presenter.section(heading);
			this.presenter.findingGroup(records.map(toFinding), (id) => this.kernel.getRuleById(id));
		}

		if (insights && this.insights.length > 0) {
			const results = await this.runInsightsIfEnabled({
				findings: allFindingsState,
				events: await this.ledger.getAllEvents(),
			});
			if (results.length > 0) {
				const heading = `INSIGHTS (${results.length})`;
				this.presenter.section(heading);

				for (const result of results) {
					this.presenter.insightEntry(result);
				}
			}
		}
	}
}
