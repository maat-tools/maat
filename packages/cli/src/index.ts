import { MaatCLI } from './cli';

new MaatCLI().run().catch((error) => {
	console.error(`[maat] ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
