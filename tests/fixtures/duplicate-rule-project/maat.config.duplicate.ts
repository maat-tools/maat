const collector = {
	id: 'probe-collector',
	provideFacts: ['probeSeed'],
	async collect() {
		return { probeSeed: [] };
	},
};

export default {
	check: { strict: false },
	collectors: [collector],
	rules: [
		['./probe-rule.ts', { instanceId: 'probe-rule-same' }],
		['./probe-rule.ts', { instanceId: 'probe-rule-same' }],
	],
};
