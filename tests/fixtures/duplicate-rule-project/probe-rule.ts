import { defineRule } from '@maat-tools/contracts';

export default defineRule((options: { instanceId: string } = { instanceId: 'default' }) => ({
	id: 'probe-rule',
	instanceId: options.instanceId,
	needFacts: ['probeSeed'],
	evaluate() {
		return {
			findings: [
				{
					ruleId: 'probe-rule',
					ruleIdentifier: { instanceId: options.instanceId },
					message: `ran ${options.instanceId}`,
					artifacts: [],
				},
			],
		};
	},
	describeArtifact() {
		return {};
	},
}));
