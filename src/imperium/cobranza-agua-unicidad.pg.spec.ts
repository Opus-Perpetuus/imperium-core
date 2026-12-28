/**
 * Unicidad de cobranza contra Postgres real: índices parciales y
 * `assert_unique_business_keys`. Sin DATABASE_URL el bloque de Postgres se omite.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import './adeudo-registro.ts';
import { proveedores_adeudo } from './adeudo-port.ts';
import { lookup_cobranza } from './cobranza-lookup-flow.ts';
import type { ImperiumDoc } from './envelope.ts';
import {
	COBRANZA_SOURCE_UNIQUE_AGUA_OPEN,
	COBRANZA_SOURCE_UNIQUE_OLD,
	COBRANZA_SOURCE_UNIQUE_OTHER,
	cobranza_source_unique_migration_sqls,
	ImperiumStore,
	load_catalog_path,
} from './store.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';

async function postgres_responde(): Promise<boolean> {
	if (!DATABASE_URL) return false;
	let sql: Bun.SQL | undefined;
	try {
		sql = new Bun.SQL(DATABASE_URL, { max: 1, idleTimeout: 0, connectionTimeout: 2 });
		await sql.unsafe('SELECT 1');
		return true;
	} catch {
		return false;
	} finally {
		await sql?.close({ timeout: 1 }).catch(() => {});
	}
}

const has_db = await postgres_responde();
const ADMIN: ImperiumDoc = {
	_id: '507f1f77bcf86cd799439013',
	_ref: 'user-menu-management-0',
};

describe('cobranza_source_unique_migration_sqls', () => {
	test('crea los dos únicos parciales y tira el unique viejo juntos', () => {
		const sqls = cobranza_source_unique_migration_sqls('"subject_control_municipal"."cobranza"');
		expect(sqls).toHaveLength(3);
		expect(sqls[0]).toContain(COBRANZA_SOURCE_UNIQUE_OTHER);
		expect(sqls[1]).toContain(COBRANZA_SOURCE_UNIQUE_AGUA_OPEN);
		expect(sqls[2]).toContain('DROP INDEX IF EXISTS');
		expect(sqls[2]).toContain(COBRANZA_SOURCE_UNIQUE_OLD);
	});
});

describe.skipIf(!has_db)('unicidad de cobranza en Postgres (#487)', () => {
	const sql = new Bun.SQL(DATABASE_URL, { max: 1, idleTimeout: 30 });
	const store = new ImperiumStore(sql, load_catalog_path());
	const contrato_id = `c${crypto.randomUUID().replace(/-/g, '').slice(0, 23)}`;
	const violation_id = `v${crypto.randomUUID().replace(/-/g, '').slice(0, 23)}`;
	const numero = `P487-${crypto.randomUUID().slice(0, 8)}`;
	const created: string[] = [];

	async function index_names(): Promise<string[]> {
		const rows = (await sql.unsafe(
			`SELECT indexname FROM pg_indexes
        WHERE schemaname = 'subject_control_municipal' AND tablename = 'cobranza'`,
		)) as Array<{ indexname: string }>;
		return rows.map((row) => row.indexname);
	}

	async function insert_charge(doc: ImperiumDoc) {
		const row = await store.insert('cobranza', doc);
		created.push(String(row._id));
		return row;
	}

	async function index_rejects_insert(source_module: string, source_id: string, status: string) {
		const probe = new Bun.SQL(DATABASE_URL, { max: 1, idleTimeout: 5 });
		try {
			await probe.unsafe(
				`INSERT INTO ${store.qt('cobranza')}
          (id, name, source_module, source_id, status, total_amount, paid_amount, balance, is_active, payload)
         VALUES ($1, $2, $3, $4, $5, 10, 0, 10, true, '{}'::jsonb)`,
				[`z${crypto.randomUUID().replace(/-/g, '').slice(0, 23)}`, 'dup', source_module, source_id, status],
			);
			return false;
		} catch {
			return true;
		} finally {
			await probe.close({ timeout: 1 }).catch(() => {});
		}
	}

	beforeAll(async () => {
		await store.ensure_catalog_columns();
		await store.ensure_orphan_tables();
		await store.ensure_unique_indexes();
		await store.insert('contrato', {
			_id: contrato_id,
			name: numero,
			contrato: numero,
			contribuyente: 'Ana Ruiz',
			adeudo: 250,
			is_active: true,
		});
	}, 120_000);

	afterAll(async () => {
		const qt = store.qt('cobranza');
		if (created.length) {
			await sql.unsafe(`DELETE FROM ${qt} WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`, [
				created,
			]);
		}
		await sql.unsafe(`DELETE FROM ${qt} WHERE source_id IN ($1, $2)`, [contrato_id, violation_id]);
		await sql.unsafe(`DELETE FROM ${store.qt('contrato')} WHERE id = $1`, [contrato_id]).catch(() => {});
		await sql.close({ timeout: 1 });
	});

	test('la migración deja los dos únicos parciales y quita el unique viejo en el mismo arranque', async () => {
		const names = await index_names();
		expect(names).toContain(COBRANZA_SOURCE_UNIQUE_OTHER);
		expect(names).toContain(COBRANZA_SOURCE_UNIQUE_AGUA_OPEN);
		expect(names).not.toContain(COBRANZA_SOURCE_UNIQUE_OLD);
		await store.ensure_unique_indexes();
		expect(await index_names()).not.toContain(COBRANZA_SOURCE_UNIQUE_OLD);
	});

	test('un contrato de agua PAGADO admite un cargo PENDIENTE nuevo', async () => {
		const paid = await insert_charge({
			name: `Cobro agua ${numero}`,
			source_module: 'agua',
			source_id: contrato_id,
			reference: numero,
			concept: 'Servicio de agua',
			total_amount: 250,
			paid_amount: 250,
			balance: 0,
			status: 'PAGADO',
			estado: 'pagado',
			currency: 'MXN',
			is_active: true,
		});
		const open = await insert_charge({
			name: `Cobro agua ${numero}`,
			source_module: 'agua',
			source_id: contrato_id,
			reference: numero,
			concept: 'Servicio de agua',
			total_amount: 250,
			paid_amount: 0,
			balance: 250,
			status: 'PENDIENTE',
			estado: 'pendiente',
			currency: 'MXN',
			is_active: true,
		});
		expect(String(open._id)).not.toBe(String(paid._id));
		expect(open.status).toBe('PENDIENTE');
	});

	test('el índice y el store rechazan un segundo cargo abierto de agua', async () => {
		const err = await store
			.insert('cobranza', {
				name: `Cobro agua ${numero}`,
				source_module: 'agua',
				source_id: contrato_id,
				reference: numero,
				concept: 'Servicio de agua',
				total_amount: 80,
				paid_amount: 0,
				balance: 80,
				status: 'PENDIENTE',
				estado: 'pendiente',
				currency: 'MXN',
				is_active: true,
			})
			.catch((error: Error) => error);
		expect((err as Error).message).toBe('Ya existe un registro con el campo source_module "agua".');

		expect(await index_rejects_insert('agua', contrato_id, 'PENDIENTE')).toBe(true);
	});

	test('lookup, liquidar y revertir eligen el cargo abierto frente al PAGADO viejo', async () => {
		await store.update('contrato', contrato_id, { adeudo: 250 });
		const found = await lookup_cobranza(store, ADMIN, numero);
		const charge = (found.data[0] as { charge: ImperiumDoc }).charge;
		expect(charge).toMatchObject({ status: 'PENDIENTE', source_id: contrato_id, balance: 250 });

		const agua = proveedores_adeudo().find((row) => row.servicio.id === 'agua');
		const settled = await agua!.liquidar(store, ADMIN, {
			proveedor: 'agua',
			origen_id: contrato_id,
			monto: 250,
			forma_pago: 'efectivo',
			sesion_id: 'caja',
		});
		expect(String((settled.legado as { charge: ImperiumDoc }).charge._id)).toBe(String(charge._id));
		expect(settled.saldo).toBe(0);

		await agua!.revertir(store, contrato_id, 250);
		const restored = await store.find_id('cobranza', String(charge._id));
		expect(restored).toMatchObject({ status: 'PENDIENTE', balance: 250 });
		const paid_rows = (
			await store.find_many('cobranza', {
				where: { source_module: 'agua', source_id: contrato_id },
				include_inactive: true,
				populate: false,
			})
		).rows.filter((row) => String(row.status).toUpperCase() === 'PAGADO');
		expect(paid_rows.length).toBeGreaterThanOrEqual(1);
	});

	test('source_module distinto de agua conserva la unicidad (source_module, source_id)', async () => {
		await insert_charge({
			name: 'Cobro infracción',
			source_module: 'violation',
			source_id: violation_id,
			reference: 'QA487',
			concept: 'Infracción',
			total_amount: 100,
			paid_amount: 100,
			balance: 0,
			status: 'PAGADO',
			estado: 'pagado',
			currency: 'MXN',
			is_active: true,
		});
		const err = await store
			.insert('cobranza', {
				name: 'Cobro infracción 2',
				source_module: 'violation',
				source_id: violation_id,
				reference: 'QA487',
				concept: 'Infracción',
				total_amount: 100,
				paid_amount: 0,
				balance: 100,
				status: 'PENDIENTE',
				currency: 'MXN',
				is_active: true,
			})
			.catch((error: Error) => error);
		expect((err as Error).message).toBe(
			'Ya existe un registro con el campo source_module "violation".',
		);

		expect(await index_rejects_insert('violation', violation_id, 'PENDIENTE')).toBe(true);
	});
});
