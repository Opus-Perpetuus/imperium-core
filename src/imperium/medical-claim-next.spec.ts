import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const routes = JSON.parse(
	readFileSync(new URL('./extra-routes.json', import.meta.url), 'utf8'),
) as Array<{ resource: string; method: string; path: string; action: string }>;
const auth_src = readFileSync(new URL('./auth.ts', import.meta.url), 'utf8');
const actions_src = readFileSync(new URL('./actions.ts', import.meta.url), 'utf8');

describe('medical-file claim-next', () => {
	test('el POST /claim-next está declarado y la sesión puede llamarlo', () => {
		expect(
			routes.some(
				(row) =>
					row.resource === 'medical-file' &&
					row.method === 'post' &&
					row.path === '/claim-next' &&
					row.action === 'claim_next',
			),
		).toBe(true);
		expect(actions_src).toContain("case 'medical-file:claim_next':");
		expect(actions_src).toContain('async function medical_claim_next');
		const start = auth_src.indexOf('const SESSION_SCOPED_EXTRAS = new Set([');
		const end = auth_src.indexOf(']);', start);
		const scoped = auth_src.slice(start, end);
		expect(scoped).toContain("'medical-file:claim_next'");
	});
});
