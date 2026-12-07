import { describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import { list_search_columns } from './list-search.ts';
import {
	SEARCH_ALL_COLUMN,
	is_noise_value,
	is_sensitive_key,
	own_search_text,
	search_all_applies,
	search_all_builder,
	search_all_depth,
	type SearchAllSource,
} from './search-all.ts';

const H = (n: number) => n.toString(16).padStart(24, '0');

/** Almacén en memoria con el mismo contrato que `ImperiumStore.search_all_source()`. */
function memory(data: Record<string, ImperiumDoc[]>, refs: Record<string, Record<string, string>>) {
	const loads: Array<{ resource: string; ids: string[] }> = [];
	const source: SearchAllSource = {
		refs_of: (resource) =>
			Object.entries(refs[resource] ?? {}).map(([field, target]) => ({ field, target })),
		load: async (resource, ids) => {
			loads.push({ resource, ids: [...ids] });
			return (data[resource] ?? []).filter((doc) => ids.includes(String(doc._id)));
		},
	};
	return { source, loads };
}

const contacto = {
	_id: H(1),
	name: 'GONZÁLEZ MARÍA',
	ciudad: 'Zapotlanejo',
	usuariosAsignados: [H(9)],
	listaDePrecios: H(5),
};
const usuario = { _id: H(9), name: 'Vendedor Uno', password: 'secreta123', pin_hash: 'abc', contacto: H(1) };
const lista = { _id: H(5), name: 'Mayoreo' };
const pedido = {
	_id: H(2),
	folio: 'P-0042',
	contacto: H(1),
	articulos: [{ product: H(3), cantidad: 2 }],
	notas_largas: 'x'.repeat(900),
	created_at: '2026-12-05T10:00:00.000Z',
};
const producto = { _id: H(3), name: 'Tornillo 1/4', codigo: 'TOR-14' };
const data = { contacto: [contacto], user: [usuario], 'lista-de-precios': [lista], pedidos: [pedido], products: [producto] };
const refs = {
	pedidos: { contacto: 'contacto', 'articulos.product': 'products' },
	contacto: { usuariosAsignados: 'user', listaDePrecios: 'lista-de-precios' },
	user: { contacto: 'contacto' },
};

describe('search_all: texto por campos y referencias (#396)', () => {
	test('un pedido se encuentra por la ciudad de su cliente y por el producto de sus partidas', async () => {
		const { source } = memory(data, refs);
		const texts = await search_all_builder(source, { depth: 2 }).build('pedidos', [pedido]);
		const text = texts.get(H(2))!;
		expect(text).toContain('P-0042');
		expect(text).toContain('Zapotlanejo');
		expect(text).toContain('GONZÁLEZ');
		expect(text).toContain('TOR-14');
		// Segundo nivel: cliente → su vendedor y su lista de precios.
		expect(text).toContain('Vendedor');
		expect(text).toContain('Mayoreo');
	});

	test('la profundidad limita la recursión: 1 nivel no trae al vendedor del cliente', async () => {
		const { source } = memory(data, refs);
		const text = (await search_all_builder(source, { depth: 1 }).build('pedidos', [pedido])).get(H(2))!;
		expect(text).toContain('Zapotlanejo');
		expect(text).not.toContain('Vendedor');
		const own = (await search_all_builder(source, { depth: 0 }).build('pedidos', [pedido])).get(H(2))!;
		expect(own).toContain('P-0042');
		expect(own).not.toContain('Zapotlanejo');
	});

	test('sin secretos, ids, fechas técnicas ni textos largos', async () => {
		const { source } = memory(data, refs);
		const text = (await search_all_builder(source, { depth: 3 }).build('pedidos', [pedido])).get(H(2))!;
		expect(text).not.toContain('secreta123');
		expect(text).not.toContain('abc');
		expect(text).not.toContain(H(1));
		expect(text).not.toContain('2026-12-05T');
		expect(text).not.toContain('xxxxxxxx');
	});

	test('ciclo contacto ↔ usuario: termina, no repite palabras y no se incluye a sí mismo', async () => {
		const { source } = memory(data, refs);
		const text = (await search_all_builder(source, { depth: 3 }).build('contacto', [contacto])).get(H(1))!;
		expect(text.split(' ').filter((w) => w === 'Zapotlanejo')).toHaveLength(1);
		expect(text).toContain('Vendedor');
	});

	test('por lotes: una consulta por recurso destino aunque sean muchos documentos', async () => {
		const many = Array.from({ length: 300 }, (_, i) => ({ ...pedido, _id: H(1000 + i) }));
		const { source, loads } = memory(data, refs);
		await search_all_builder(source, { depth: 1 }).build('pedidos', many);
		expect(loads.filter((l) => l.resource === 'contacto')).toHaveLength(1);
		expect(loads.filter((l) => l.resource === 'products')).toHaveLength(1);
	});

	test('memoria acotada: la caché nunca pasa su tope y el texto respeta el máximo', async () => {
		const many = Array.from({ length: 50 }, (_, i) => ({ _id: H(5000 + i), name: `C${i}`, ciudad: `Ciudad${i}` }));
		const pedidos = many.map((c, i) => ({ _id: H(9000 + i), folio: `F${i}`, contacto: c._id }));
		const { source } = memory({ contacto: many }, { pedidos: { contacto: 'contacto' } });
		const builder = search_all_builder(source, { depth: 1, cache_limit: 10, max_chars: 40 });
		const texts = await builder.build('pedidos', pedidos);
		expect(builder.cache_size()).toBeLessThanOrEqual(10);
		for (const text of texts.values()) expect(text.length).toBeLessThanOrEqual(40);
		expect(texts.get(H(9007))).toContain('Ciudad7');
	});

	test('reglas genéricas de exclusión', () => {
		for (const key of ['password', 'pin_hash', 'accessToken', 'api_key', 'client_secret', 'nip']) {
			expect(is_sensitive_key(key)).toBe(true);
		}
		for (const key of ['name', 'ciudad', 'picking', 'pinned_note_title', 'telefono']) {
			expect(is_sensitive_key(key)).toBe(false);
		}
		expect(is_noise_value(H(7))).toBe(true);
		expect(is_noise_value('https://x.test/a.png')).toBe(true);
		expect(is_noise_value('<p>hola</p>')).toBe(true);
		expect(is_noise_value('Zapotlanejo')).toBe(false);
		expect(own_search_text({ _id: H(1), ref: 'user-menu-management-0', name: 'Ana' })).toBe('Ana');
		expect(search_all_applies('messages')).toBe(false);
		expect(search_all_applies('document-change-history')).toBe(false);
		expect(search_all_applies('pedidos')).toBe(true);
	});

	test('profundidad configurable: SEARCH_REF_DEPTH / ?profundidad=, de 0 a 3', () => {
		const before = process.env.SEARCH_REF_DEPTH;
		delete process.env.SEARCH_REF_DEPTH;
		expect(search_all_depth()).toBe(2);
		expect(search_all_depth('1')).toBe(1);
		expect(search_all_depth('9')).toBe(3);
		expect(search_all_depth('-4')).toBe(0);
		process.env.SEARCH_REF_DEPTH = '1';
		expect(search_all_depth()).toBe(1);
		if (before === undefined) delete process.env.SEARCH_REF_DEPTH;
		else process.env.SEARCH_REF_DEPTH = before;
	});

	test('la búsqueda de cada módulo usa search_all solo si la tabla ya tiene la columna (BD vieja igual que hoy)', () => {
		expect(list_search_columns('pedidos', ['name', 'search_field', 'folio'])).not.toContain(SEARCH_ALL_COLUMN);
		expect(list_search_columns('pedidos', ['name', 'search_field', SEARCH_ALL_COLUMN])).toContain(SEARCH_ALL_COLUMN);
		expect(list_search_columns('contacto', ['name', SEARCH_ALL_COLUMN, 'rfc'])).toContain(SEARCH_ALL_COLUMN);
	});
});

// Con Postgres (REINDEX_TEST_DATABASE_URL): el botón crea la columna e índice en una tabla vieja y escribe solo lo que cambia.
const PG = process.env.REINDEX_TEST_DATABASE_URL;
describe.skipIf(!PG)('search_all en Postgres: BD de versión anterior (#396)', () => {
	test('ensure_search_all_column agrega columna + índice; set_search_all es idempotente; el arranque la detecta', async () => {
		const { ImperiumStore } = await import('./store.ts');
		const sql = new Bun.SQL(PG!);
		const table = `search_all_vieja_${process.pid}`;
		try {
			await sql.unsafe('CREATE EXTENSION IF NOT EXISTS pg_trgm');
			// Tabla como las de versiones anteriores: sin search_all.
			await sql.unsafe(`CREATE TABLE public.${table} (id text primary key, name text, search_field text, updated_at text)`);
			await sql.unsafe(`INSERT INTO public.${table} VALUES ('a', 'Pedido A', NULL, 'viejo'), ('b', 'Pedido B', NULL, 'viejo')`);
			const fake = {
				sql,
				search_all_ready: new Set<string>(),
				has: () => true,
				qt: () => `"public"."${table}"`,
				loc: () => ({ table, columns: [] }),
			} as unknown as InstanceType<typeof ImperiumStore>;
			const proto = ImperiumStore.prototype;
			(fake as unknown as { has_search_all: unknown }).has_search_all = proto.has_search_all;
			expect(await proto.ensure_search_all_column.call(fake, 'pedidos')).toBe(true);
			const cols = await sql.unsafe(
				`SELECT column_name FROM information_schema.columns WHERE table_name = '${table}' AND column_name = 'search_all'`,
			);
			expect(cols).toHaveLength(1);
			const idx = await sql.unsafe(`SELECT indexname FROM pg_indexes WHERE tablename = '${table}'`);
			expect(idx.map((r: { indexname: string }) => r.indexname)).toContain(`trgm_${table}_search_all`);
			const rows = [
				{ id: 'a', search_all: 'Pedido A Zapotlanejo' },
				{ id: 'b', search_all: 'Pedido B Tepatitlán' },
			];
			expect(await proto.set_search_all.call(fake, 'pedidos', rows)).toBe(2);
			expect(await proto.set_search_all.call(fake, 'pedidos', rows)).toBe(0);
			const hit = await sql.unsafe(`SELECT id, updated_at FROM public.${table} WHERE search_all ILIKE '%zapotlanejo%'`);
			expect(hit.map((r: { id: string; updated_at: string }) => [r.id, r.updated_at])).toEqual([['a', 'viejo']]);
			// Arranque siguiente: la detecta sin volver a correr el botón.
			const boot = { sql, search_all_ready: new Set<string>() } as unknown as InstanceType<typeof ImperiumStore>;
			await proto.load_search_all_columns.call(boot);
			expect((boot as unknown as { search_all_ready: Set<string> }).search_all_ready.has(`"public"."${table}"`)).toBe(true);
		} finally {
			await sql.unsafe(`DROP TABLE IF EXISTS public.${table}`);
			await sql.close();
		}
	});
});
