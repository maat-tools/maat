const collector = {
	id: 'probe-collector',
	provideFacts: ['probeSeed'],
	async collect() {
		return { probeSeed: [] };
	},
};

const rule = {
	instanceId: 'probe-rule',
	id: 'probe-rule',
	needFacts: ['probeSeed'],
	evaluate() {
		return { findings: [] };
	},
	describeArtifact() {
		return {};
	},
};

export default {
	check: { strict: false },
	collectors: [collector],
	rules: [rule],
	ledger: ['./probe-ledger.ts', {}],
};
