export type FindingSeverity = 'warning' | 'error';

export type Artifact = {
	kind: string;
	data: unknown;
};

type FindingBase = {
	ruleId: string;
	instanceId: string;
	fingerprint: string;
	message: string;
	artifacts: Artifact[];
	severity?: FindingSeverity;
};

export type Finding =
	| (FindingBase & {
			requiresVerification: true;
			codeHash: string;
	  })
	| (FindingBase & {
			requiresVerification?: false;
			codeHash?: string;
	  });
