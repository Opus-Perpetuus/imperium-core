import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

const ROOT = join(import.meta.dir, '../../../..');

describe('control de emergencias category modules', () => {
	test('el catálogo lista las tres categorías', () => {
		const catalog = JSON.parse(readFileSync(join(ROOT, 'modular/catalog.json'), 'utf8')) as {
			subjects: Array<{ slug: string; modules?: Array<{ resource?: string }> }>;
		};
		const subject = catalog.subjects.find((row) => row.slug === 'control-emergencias');
		const resources = new Set((subject?.modules ?? []).map((row) => row.resource));
		for (const resource of [
			'categoria-despensa-solidaria',
			'categoria-inventario-sanitario',
			'categoria-directorio-contactos',
		]) {
			expect(resources.has(resource), resource).toBe(true);
		}
	});
});
