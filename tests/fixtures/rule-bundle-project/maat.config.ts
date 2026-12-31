import { defineRuleBundle } from '@maat-tools/contracts';

const collector = {
	id: 'bundle-collector',
	provideFacts: ['bundleSeed'],
	async collect() {
		return { bundleSeed: ['raw-item'] };
	},
};

const classifier = {
	id: 'bundle-classifier',
	needFacts: ['bundleSeed'],
	provideFacts: ['bundleClassified'],
	async classify(facts?: { bundleSeed?: string[] }) {
		return {
			facts: {
				bundleClassified: (facts?.bundleSeed ?? []).map((item) => `classified:${item}`),
			},
		};
	},
};

const enricher = {
	id: 'bundle-enricher',
	needFacts: ['bundleSeed'],
	optionalNeedFacts: ['bundleClassified'],
	provideFacts: ['bundleEnriched'],
	async enrich(facts?: { bundleSeed?: string[]; bundleClassified?: string[] }) {
		const source = facts?.bundleClassified ?? facts?.bundleSeed ?? [];
		return {
			facts: {
				bundleEnriched: source.map((item) => `enriched:${item}`),
			},
		};
	},
};

const rule = {
	instanceId: 'bundle-rule',
	id: 'bundle-rule',
	needFacts: ['bundleEnriched'],
	evaluate(facts: { bundleEnriched: string[] }) {
		return {
			findings: facts.bundleEnriched.map((value) => ({
				ruleId: 'bundle-rule',
				ruleIdentifier: { value },
				message: `bundle: ${value}`,
				artifacts: [],
				codeHash: 'bundle-hash',
			})),
		};
	},
	describeArtifact() {
		return {};
	},
};

export default {
	check: { strict: false },
	collectors: [collector],
	rules: [defineRuleBundle({ rule, classifier, enricher })],
};
