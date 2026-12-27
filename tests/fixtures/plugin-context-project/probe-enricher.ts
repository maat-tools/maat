import { defineEnricher } from '@maat-tools/contracts';

export default defineEnricher((_config: Record<string, never>, context) => {
	context.logger.warn(`probe-enricher rootDir=${context.rootDir}`);
	return {
		id: 'probe-enricher',
		needFacts: ['probeSeed'],
		provideFacts: ['probeEnriched'],
		async enrich() {
			return { facts: { probeEnriched: [] } };
		},
	};
});
