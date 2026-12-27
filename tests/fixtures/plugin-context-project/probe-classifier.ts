import { defineClassifier } from '@maat-tools/contracts';

export default defineClassifier((_config: Record<string, never>, context) => {
	context.logger.warn(`probe-classifier rootDir=${context.rootDir}`);
	return {
		id: 'probe-classifier',
		needFacts: ['probeSeed'],
		provideFacts: ['probeClassified'],
		async classify() {
			return { facts: { probeClassified: [] } };
		},
	};
});
