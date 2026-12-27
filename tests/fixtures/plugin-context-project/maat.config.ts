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
	collectors: [['./probe-collector.ts', {}]],
	classifiers: [['./probe-classifier.ts', {}]],
	enrichers: [['./probe-enricher.ts', {}]],
	rules: [rule],
	ledger: ['./probe-ledger.ts', {}],
};
