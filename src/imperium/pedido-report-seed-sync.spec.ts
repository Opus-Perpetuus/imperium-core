import { execFileSync } from 'node:child_process';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { ImperiumDoc } from './envelope.ts';
import seeds from './pedido-report-seeds.json';
import {
	SEED_FIELDS_FIELD,
	SEED_FINGERPRINT_FIELD,
	seed_content_fields,
	seed_fingerprint,
} from './seed-override.ts';
import {
	PEDIDO_REPORT_REFS,
	official_pedido_report_docs,
	sync_pedido_report_seeds,
} from './pedido-report-seed-sync.ts';

/** Última semilla oficial antes de `{{qr}}` (#787). */
const PRE_QR_COMMIT = 'f91fe0cab';

function fake_log() {
	const lines: { level: 'info' | 'warn'; text: string }[] = [];
	return {
		lines,
		info: (text: string) => lines.push({ level: 'info', text }),
		warn: (text: string) => lines.push({ level: 'warn', text }),
	};
}

function memory_store(rows: ImperiumDoc[] = [], installed = true) {
	const writes: { op: 'insert' | 'update'; doc: ImperiumDoc }[] = [];
	const store = {
		has: (resource: string) => installed && resource === 'reports',
		async find_where(_resource: string, where: Record<string, unknown>) {
			const ref = where._ref ?? where.ref;
			return rows.find((row) => row._ref === ref || row.ref === ref) ?? null;
		},
		async insert(_resource: string, doc: ImperiumDoc) {
			const row = { ...doc, _id: `id-${rows.length + 1}` };
			rows.push(row);
			writes.push({ op: 'insert', doc });
			return row;
		},
		async update(_resource: string, id: string, patch: ImperiumDoc) {
			const row = rows.find((item) => item._id === id)!;
			Object.assign(row, patch);
			writes.push({ op: 'update', doc: patch });
			return row;
		},
	};
	return { store, rows, writes };
}

function pre_qr_docs(): ImperiumDoc[] {
	const raw = execFileSync(
		'git',
		['show', `${PRE_QR_COMMIT}:modular/core/src/imperium/pedido-report-seeds.json`],
		{ encoding: 'utf8' },
	);
	return (JSON.parse(raw) as Array<{ doc: ImperiumDoc }>).map((seed, index) => ({
		...seed.doc,
		_id: `pre-${index + 1}`,
		// Postgres devuelve el booleano como texto y esa fila no trae huella.
		is_active: 'true',
	}));
}

describe('sincronización de plantillas oficiales de pedidos', () => {
	test('las dos plantillas vigentes traen {{qr}}', () => {
		const docs = official_pedido_report_docs();
		expect(docs.map((doc) => doc._ref)).toEqual([...PEDIDO_REPORT_REFS]);
		for (const doc of docs) expect(String(doc.html_content)).toContain('{{qr}}');
		expect(seeds.map((seed) => seed.doc._ref)).toEqual([...PEDIDO_REPORT_REFS]);
	});

	test('base vacía: crea las dos con {{qr}} y la huella de la semilla', async () => {
		const { store, rows } = memory_store();
		const log = fake_log();
		const decisions = await sync_pedido_report_seeds(store, { log });
		expect(decisions.map((decision) => decision.action)).toEqual(['crear', 'crear']);
		expect(log.lines).toEqual([]);
		expect(rows).toHaveLength(2);
		for (const doc of official_pedido_report_docs()) {
			const row = rows.find((item) => item._ref === doc._ref)!;
			const fields = seed_content_fields(doc);
			expect(String(row.html_content)).toContain('{{qr}}');
			expect(row.html_content).toBe(doc.html_content);
			expect(row[SEED_FINGERPRINT_FIELD]).toBe(seed_fingerprint(doc, fields));
			expect(row[SEED_FIELDS_FIELD]).toEqual(fields);
		}
	});

	test('oficial anterior sin estampa ni {{qr}} se actualiza a la semilla vigente', async () => {
		const previous = pre_qr_docs();
		expect(previous.map((doc) => doc._ref)).toEqual([...PEDIDO_REPORT_REFS]);
		for (const doc of previous) {
			expect(String(doc.html_content)).not.toContain('{{qr}}');
			expect(doc[SEED_FINGERPRINT_FIELD]).toBeUndefined();
			expect(doc[SEED_FIELDS_FIELD]).toBeUndefined();
		}
		const { store, rows, writes } = memory_store(previous);
		const log = fake_log();
		const decisions = await sync_pedido_report_seeds(store, { log });
		expect(decisions.map((decision) => decision.action)).toEqual(['actualizar', 'actualizar']);
		expect(decisions.every((decision) => decision.motivo.includes('semilla oficial anterior'))).toBe(true);
		for (const doc of official_pedido_report_docs()) {
			const row = rows.find((item) => item._ref === doc._ref)!;
			expect(row.html_content).toBe(doc.html_content);
			expect(String(row.html_content)).toContain('{{qr}}');
			expect(row[SEED_FINGERPRINT_FIELD]).toBe(seed_fingerprint(doc, seed_content_fields(doc)));
		}
		expect(log.lines.map((line) => line.level)).toEqual(['info', 'info']);
		expect(log.lines[0]!.text).toContain('Pedido | Formato de impresión');
		expect(log.lines[1]!.text).toContain('Pedido | Hoja de surtido');

		writes.length = 0;
		const again = await sync_pedido_report_seeds(store, { log: fake_log() });
		expect(again.map((decision) => decision.action)).toEqual(['al-dia', 'al-dia']);
		expect(writes).toEqual([]);
	});

	test('personalizada por el cliente, sin estampa, no se sobrescribe', async () => {
		const custom: ImperiumDoc[] = official_pedido_report_docs().map((doc, index) => ({
			...doc,
			_id: `custom-${index + 1}`,
			html_content: `<p>Formato del cliente ${index}</p>`,
		}));
		expect(custom.every((row) => row[SEED_FINGERPRINT_FIELD] == null && row[SEED_FIELDS_FIELD] == null)).toBe(true);
		const { store, rows, writes } = memory_store(custom);
		const log = fake_log();
		const decisions = await sync_pedido_report_seeds(store, { log });
		expect(decisions.map((decision) => decision.action)).toEqual(['personalizado', 'personalizado']);
		expect(writes).toEqual([]);
		expect(rows.map((row) => row.html_content)).toEqual(custom.map((row) => row.html_content));
		expect(log.lines).toHaveLength(2);
		expect(log.lines.every((line) => line.level === 'warn')).toBe(true);
		expect(log.lines[0]!.text).toContain('Reports «Pedido | Formato de impresión» (reports-pedido-tablero-0)');
		expect(log.lines[0]!.text).toContain('personalizado por el cliente');
		expect(log.lines[1]!.text).toContain('Reports «Pedido | Hoja de surtido» (reports-pedido-surtido-0)');
		const again = await sync_pedido_report_seeds(store, { log: fake_log() });
		expect(again.map((decision) => decision.action)).toEqual(['personalizado', 'personalizado']);
		expect(rows.map((row) => row.html_content)).toEqual(custom.map((row) => row.html_content));
	});

	test('repetir la sincronización sobre la semilla vigente no reescribe', async () => {
		const { store, rows, writes } = memory_store();
		await sync_pedido_report_seeds(store, { log: fake_log() });
		const html = rows.map((row) => row.html_content);
		writes.length = 0;
		const decisions = await sync_pedido_report_seeds(store, { log: fake_log() });
		expect(decisions.map((decision) => decision.action)).toEqual(['al-dia', 'al-dia']);
		expect(writes).toEqual([]);
		expect(rows.map((row) => row.html_content)).toEqual(html);
		expect(rows.every((row) => String(row.html_content).includes('{{qr}}'))).toBe(true);
	});

	test('sin tabla de reportes no hace nada', async () => {
		const { store, rows } = memory_store([], false);
		expect(await sync_pedido_report_seeds(store, { log: fake_log() })).toEqual([]);
		expect(rows).toEqual([]);
	});

	test('ensure_defaults llama la sincronización y un fallo no aborta el arranque', () => {
		const src = readFileSync(new URL('./store.ts', import.meta.url), 'utf8');
		const start = src.indexOf('async ensure_defaults(');
		const body = src.slice(start, src.indexOf('async seed_default_employee(', start));
		expect(body).toContain('sync_pedido_report_seeds');
		expect(body).toContain('Plantillas de pedidos incompletas, sigue en el próximo arranque');
	});
});
