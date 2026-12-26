import { describe, expect, test } from 'bun:test';
import { layer } from './index';

describe('layer() input validation', () => {
	test('throws when target is empty', () => {
		expect(() => layer('')).toThrow('layer() requires a non-empty target');
	});

	test('throws when target is a relative path', () => {
		expect(() => layer('./src/**')).toThrow('layer() target cannot be a relative path');
		expect(() => layer('../src/**')).toThrow('layer() target cannot be a relative path');
	});
});
