import { afterEach, describe, expect, test } from 'bun:test';
import { caught_http_error, type ImperiumDoc } from './envelope.ts';
import { MAX_USERS_CODE, MaxUsersError, assert_cupo_usuarios, max_users_limite } from './max-users.ts';
import { ImperiumStore, load_catalog_path } from './store.ts';

const ANA = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const BETO = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const CONTEO = 'AS max_users_n';

afterEach(() => {
	delete process.env.IMPERIUM_MAX_USERS;
});

function usuario(extra: ImperiumDoc = {}): ImperiumDoc {
	return { _id: ANA, name: 'Ana', email: 'ana@ejemplo.mx', is_active: true, ...extra };
}

function store_falso(opts: { activos: number; antes?: ImperiumDoc; despues?: ImperiumDoc }) {
	const consultas: Array<{ sql: string; params: unknown[] }> = [];
	const sql = {
		unsafe: async (query: string, params: unknown[] = []) => {
			consultas.push({ sql: query, params });
			if (query.includes(CONTEO)) return [{ max_users_n: opts.activos }];
			const { _id, ...resto } = opts.despues ?? usuario();
			return [{ id: _id, ...resto, payload: { ...resto } }];
		},
	};
	const store = new ImperiumStore(sql as unknown as Bun.SQL, load_catalog_path());
	store.set_installed_subjects(['subject-configuracion', 'subject-configuraciones-de-vista', 'subject-planeacion']);
	const store_any = store as unknown as {
		find_id: ImperiumStore['find_id'];
		assert_unique_business_keys: ImperiumStore['assert_unique_business_keys'];
	};
	store_any.find_id = async () => (opts.antes ? { ...opts.antes } : null);
	store_any.assert_unique_business_keys = async () => undefined;
	return {
		store,
		conteos: () => consultas.filter((c) => c.sql.includes(CONTEO)),
		escrituras: () => consultas.filter((c) => /^\s*(INSERT INTO|UPDATE)\s/.test(c.sql)),
	};
}

async function error_de(p: Promise<unknown>): Promise<unknown> {
	return p.then(
		() => null,
		(err) => err,
	);
}

describe('IMPERIUM_MAX_USERS', () => {
	test('solo un entero ≥ 1 activa el límite', () => {
		expect(max_users_limite({ IMPERIUM_MAX_USERS: '1' })).toBe(1);
		expect(max_users_limite({ IMPERIUM_MAX_USERS: ' 25 ' })).toBe(25);
		for (const v of [undefined, '', '  ', '0', '-1', '1.5', 'abc', 'null', '1e3', '99999999999999999999']) {
			expect(max_users_limite({ IMPERIUM_MAX_USERS: v })).toBeNull();
		}
	});

	test('sin límite válido el alta no cuenta usuarios ni se bloquea', async () => {
		for (const v of [undefined, '', '0', '-3', 'null', 'abc']) {
			if (v === undefined) delete process.env.IMPERIUM_MAX_USERS;
			else process.env.IMPERIUM_MAX_USERS = v;
			const { store, conteos, escrituras } = store_falso({ activos: 50, despues: usuario({ _id: BETO }) });
			await store.insert('user', usuario({ _id: BETO }));
			expect(conteos()).toHaveLength(0);
			expect(escrituras().length).toBeGreaterThan(0);
		}
	});

	test('otros recursos no se validan', async () => {
		let llamado = false;
		await assert_cupo_usuarios('products', null, {}, async () => {
			llamado = true;
			return 99;
		}, { IMPERIUM_MAX_USERS: '1' });
		expect(llamado).toBe(false);
	});
});

describe('max_users = 1 en el store', () => {
	test('bloquea la 2.ª alta activa con 409 max_users_alcanzado', async () => {
		process.env.IMPERIUM_MAX_USERS = '1';
		const { store, conteos, escrituras } = store_falso({ activos: 1 });
		const err = await error_de(store.insert('user', { name: 'Beto', email: 'beto@ejemplo.mx' }));
		expect(err).toBeInstanceOf(MaxUsersError);
		expect((err as MaxUsersError).status).toBe(409);
		expect((err as MaxUsersError).code).toBe(MAX_USERS_CODE);
		expect(escrituras()).toHaveLength(0);
		expect(conteos()[0]!.sql).toContain('is_active IS DISTINCT FROM false');
		expect(conteos()[0]!.sql).toContain("payload->>'counts_toward_max_users'");
		const http = caught_http_error(err);
		expect(http.status).toBe(409);
		expect(http.code).toBe('max_users_alcanzado');
		expect(http.message).toContain('límite de 1 usuario activo');
	});

	test('bloquea reactivar un inactivo cuando ya hay 1 activo (también como usuario)', async () => {
		process.env.IMPERIUM_MAX_USERS = '1';
		for (const resource of ['user', 'usuario']) {
			const { store, conteos, escrituras } = store_falso({
				activos: 1,
				antes: usuario({ _id: BETO, is_active: false }),
			});
			const err = await error_de(store.update(resource, BETO, { is_active: true }));
			expect((err as MaxUsersError).code).toBe(MAX_USERS_CODE);
			expect(conteos()[0]!.params).toEqual([BETO]);
			expect(escrituras()).toHaveLength(0);
		}
	});

	test('editar al activo en el tope o por encima no se bloquea', async () => {
		process.env.IMPERIUM_MAX_USERS = '1';
		const { store, conteos, escrituras } = store_falso({
			activos: 3,
			antes: usuario(),
			despues: usuario({ name: 'Ana María', email: 'ana.maria@ejemplo.mx' }),
		});
		const saved = await store.update('user', ANA, { name: 'Ana María', email: 'ana.maria@ejemplo.mx' });
		expect(saved?.name).toBe('Ana María');
		expect(conteos()).toHaveLength(0);
		expect(escrituras().length).toBeGreaterThan(0);
	});

	test('desactivar en el tope se permite y luego cabe otra alta', async () => {
		process.env.IMPERIUM_MAX_USERS = '1';
		const baja = store_falso({ activos: 1, antes: usuario(), despues: usuario({ is_active: false }) });
		const saved = await baja.store.remove('user', ANA);
		expect(saved?.is_active).toBe(false);
		expect(baja.conteos()).toHaveLength(0);

		const alta = store_falso({ activos: 0, despues: usuario({ _id: BETO }) });
		const created = await alta.store.insert('user', { name: 'Beto', email: 'beto@ejemplo.mx' });
		expect(String(created._id)).toBe(BETO);
		expect(alta.conteos()).toHaveLength(1);
	});

	test('crear un usuario inactivo no se bloquea', async () => {
		process.env.IMPERIUM_MAX_USERS = '1';
		const { store, conteos, escrituras } = store_falso({ activos: 1, despues: usuario({ is_active: false }) });
		await store.insert('user', { name: 'Beto', email: 'beto@ejemplo.mx', is_active: false });
		expect(conteos()).toHaveLength(0);
		expect(escrituras().length).toBeGreaterThan(0);
	});

	test('counts_toward_max_users: false no cuenta ni se bloquea; volverla a contar sí ocupa cupo', async () => {
		process.env.IMPERIUM_MAX_USERS = '1';
		const soporte = store_falso({ activos: 1, despues: usuario({ counts_toward_max_users: false }) });
		await soporte.store.insert('user', { name: 'Soporte', email: 'soporte@ejemplo.mx', counts_toward_max_users: false });
		expect(soporte.conteos()).toHaveLength(0);

		const reactivar = store_falso({
			activos: 1,
			antes: usuario({ is_active: false, counts_toward_max_users: false }),
		});
		await reactivar.store.update('user', ANA, { is_active: true });
		expect(reactivar.conteos()).toHaveLength(0);

		const contar = store_falso({ activos: 1, antes: usuario({ counts_toward_max_users: false }) });
		const err = await error_de(contar.store.update('user', ANA, { counts_toward_max_users: true }));
		expect((err as MaxUsersError).code).toBe(MAX_USERS_CODE);
	});
});
