import { defineCollector } from '@maat-tools/contracts';

export default defineCollector((_config: Record<string, never>, context) => {
	context.logger.warn(`probe-collector rootDir=${context.rootDir}`);
	return {
		id: 'probe-collector',
		provideFacts: ['probeSeed'],
		async collect() {
			return { probeSeed: [] };
		},
	};
});
