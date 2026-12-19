import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	MENU_REF_DEVOLUCIONES,
	permiso_plantilla_ticket_choferes,
	permiso_plantilla_ticket_offline,
	permisos_adjunto_firma,
	permisos_devolucion,
	regla_plantilla_ticket_offline,
} from '../../../seed-src/components/user-group/flujo-grupos-acceso.ts';
import { assert_http_access, HttpAccessDeniedError } from './auth.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import {
	DEVOLUCIONES_ACCESS_RIGHTS,
	DEVOLUCIONES_MENU_GROUPS,
	DEVOLUCIONES_MENU_REF,
	DEVOLUCIONES_RECORD_RULES,
	ensure_devoluciones_access,
} from './devoluciones-acceso-seed.ts';
import { parse_module_data_file } from './module-data.ts';

const MENU_ID = 'menu-devoluciones-1';
const GRUPOS = ['user-group-choferes', 'user-group-almacen', 'user-group-logistica'] as const;

type Row = ImperiumDoc;

function memory_store(seed: Record<string, Row[]>) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) {
		data[key] = rows.map((row) => ({ ...row }));
	}
	const inserts: Array<{ resource: string; doc: Row }> = [];
	const updates: Array<{ resource: string; id: string; patch: Row }> = [];
	const store = {
		data,
		inserts,
		updates,
		has(resource: string) {
			return Object.hasOwn(data, resource);
		},
		is_model_installed() {
			return true;
		},
		async *scan(resource: string, _opts: { include_inactive?: boolean } = {}) {
			yield (data[resource] ?? []).map((row) => ({ ...row }));
		},
		async insert(resource: string, doc: Row) {
			const row = { ...doc, _id: doc._id ?? `id-${crypto.randomUUID()}` };
			data[resource] = data[resource] ?? [];
			data[resource].push(row);
			inserts.push({ resource, doc: row });
			return row;
		},
		async update(resource: string, id: string, patch: Row) {
			const rows = data[resource] ?? [];
			const index = rows.findIndex((row) => String(row._id) === String(id));
			if (index < 0) return null;
			rows[index] = { ...rows[index], ...patch, _id: id };
			updates.push({ resource, id, patch });
			return rows[index];
		},
	};
	return store as unknown as ImperiumStore & {
		data: Record<string, Row[]>;
		inserts: Array<{ resource: string; doc: Row }>;
		updates: Array<{ resource: string; id: string; patch: Row }>;
	};
}

function base(extra: {
	menus?: Row[];
	groups?: Row[];
	rights?: Row[];
	rules?: Row[] | false;
} = {}) {
	const seed: Record<string, Row[]> = {
		'menu-management': extra.menus ?? [
			{ _id: MENU_ID, _ref: DEVOLUCIONES_MENU_REF, name: 'Devoluciones' },
		],
		'user-group': extra.groups ?? [
			{ _id: 'g-choferes', _ref: 'user-group-choferes', name: 'Choferes', menus_ids: [] },
			{ _id: 'g-almacen', _ref: 'user-group-almacen', name: 'Almacén', menus_ids: [] },
			{ _id: 'g-logistica', _ref: 'user-group-logistica', name: 'Logística', menus_ids: [] },
			{ _id: 'g-vendedores', _ref: 'user-group-vendedores', name: 'Vendedores', menus_ids: [] },
		],
		'access-rights': extra.rights ?? [],
	};
	if (extra.rules !== false) seed['record-rules'] = extra.rules ?? [];
	return memory_store(seed);
}

const CAMPOS = [
	'_ref',
	'name',
	'description',
	'model_id',
	'group_id',
	'allow_read',
	'allow_create',
	'allow_update',
	'allow_delete',
] as const;

function pick(row: Record<string, unknown>) {
	const out: Record<string, unknown> = {};
	for (const key of CAMPOS) out[key] = row[key];
	return out;
}

describe('siembra de accesos de Devoluciones', () => {
	test('base vacía crea las 30 filas y anexa el menú a los 3 grupos', async () => {
		const store = base();
		const result = await ensure_devoluciones_access(store);
		expect(result.rights).toEqual(DEVOLUCIONES_ACCESS_RIGHTS.map((row) => row._ref));
		expect(result.rules).toEqual(DEVOLUCIONES_RECORD_RULES.map((row) => row._ref));
		expect(result.groups).toEqual(['g-choferes', 'g-almacen', 'g-logistica']);
		expect(store.data['access-rights']).toHaveLength(30);
		expect(store.inserts.filter((call) => call.resource === 'access-rights')).toHaveLength(30);
		expect(store.data['record-rules']).toHaveLength(1);
		expect(store.inserts.filter((call) => call.resource === 'record-rules')).toHaveLength(1);
		for (const row of store.data['access-rights'] ?? []) {
			expect(row.is_active).toBe(true);
			expect(row.allow_delete).toBe(false);
		}
		for (const id of ['g-choferes', 'g-almacen', 'g-logistica']) {
			const group = store.data['user-group']?.find((row) => row._id === id);
			expect(group?.menus_ids).toEqual([MENU_ID]);
		}
		const vendedores = store.data['user-group']?.find((row) => row._ref === 'user-group-vendedores');
		expect(vendedores?.menus_ids).toEqual([]);
		expect(
			store.data['access-rights']
				?.filter((row) => row.group_id === 'user-group-vendedores')
				.map((row) => row._ref),
		).toEqual([
			'vendedores-access-rights-epson-ticket-template',
			'vendedores-access-rights-zpl-management',
		]);
		expect(DEVOLUCIONES_MENU_GROUPS).toEqual([...GRUPOS]);
	});

	test('la segunda corrida no crea ni actualiza nada', async () => {
		const store = base();
		await ensure_devoluciones_access(store);
		store.inserts.length = 0;
		store.updates.length = 0;
		const second = await ensure_devoluciones_access(store);
		expect(second).toEqual({ rights: [], rules: [], groups: [] });
		expect(store.inserts).toEqual([]);
		expect(store.updates).toEqual([]);
		expect(store.data['access-rights']).toHaveLength(30);
		expect(store.data['record-rules']).toHaveLength(1);
		const refs = (store.data['access-rights'] ?? []).map((row) => row._ref);
		expect(new Set(refs).size).toBe(30);
	});

	test('no pisa un _ref existente y respeta menus_ids en JSON', async () => {
		const previa: Row = {
			_id: 'ar-choferes',
			_ref: 'delivery-return-access-rights-choferes',
			name: 'viejo',
			description: 'distinto',
			model_id: 'DeliveryReturn',
			group_id: 'user-group-choferes',
			allow_read: true,
			allow_create: true,
			allow_update: false,
			allow_delete: true,
			is_active: false,
		};
		const store = base({
			rights: [previa],
			groups: [
				{
					_id: 'g-choferes',
					_ref: 'user-group-choferes',
					menus_ids: [MENU_ID, 'menu-pedidos'],
				},
				{
					_id: 'g-almacen',
					_ref: 'user-group-almacen',
					menus_ids: '["menu-recepcion","menu-conteo"]',
				},
				{
					_id: 'g-logistica',
					_ref: 'user-group-logistica',
					menus_ids: '',
				},
				{
					_id: 'g-vendedores',
					_ref: 'user-group-vendedores',
					menus_ids: '["menu-ventas"]',
				},
			],
		});
		const result = await ensure_devoluciones_access(store);
		expect(result.rights).not.toContain('delivery-return-access-rights-choferes');
		const choferes = store.data['access-rights']?.filter(
			(row) => row._ref === 'delivery-return-access-rights-choferes',
		);
		expect(choferes).toHaveLength(1);
		expect(choferes?.[0]).toMatchObject({
			allow_update: false,
			allow_delete: true,
			is_active: false,
			name: 'viejo',
			description: 'distinto',
		});
		expect(store.data['access-rights']).toHaveLength(30);
		expect(store.updates.filter((call) => call.resource === 'access-rights')).toEqual([]);
		expect(store.updates.map((call) => call.id).sort()).toEqual(['g-almacen', 'g-logistica']);
		const almacen = store.data['user-group']?.find((row) => row._id === 'g-almacen');
		expect(almacen?.menus_ids).toEqual(['menu-recepcion', 'menu-conteo', MENU_ID]);
		const grupo_choferes = store.data['user-group']?.find((row) => row._id === 'g-choferes');
		expect(grupo_choferes?.menus_ids).toEqual([MENU_ID, 'menu-pedidos']);
		const vendedores = store.data['user-group']?.find((row) => row._id === 'g-vendedores');
		expect(vendedores?.menus_ids).toEqual('["menu-ventas"]');
	});

	test('sin el menú de Devoluciones no toca grupos', async () => {
		const store = base({
			menus: [{ _id: 'menu-otro', _ref: 'otro-menu', name: 'Otro' }],
			groups: [
				{ _id: 'g-choferes', _ref: 'user-group-choferes', menus_ids: ['menu-otro'] },
				{ _id: 'g-almacen', _ref: 'user-group-almacen', menus_ids: null },
				{ _id: 'g-logistica', _ref: 'user-group-logistica', menus_ids: '' },
			],
		});
		const antes = structuredClone(store.data['user-group']);
		const result = await ensure_devoluciones_access(store);
		expect(result.groups).toEqual([]);
		expect(store.updates).toEqual([]);
		expect(store.data['user-group']).toEqual(antes);
		expect(result.rights).toHaveLength(30);
	});

	test('paridad con el backend en los tres grupos', () => {
		expect(DEVOLUCIONES_MENU_REF).toBe(MENU_REF_DEVOLUCIONES);
		expect(DEVOLUCIONES_ACCESS_RIGHTS).toHaveLength(30);
		const grupos = new Set<string>(GRUPOS);
		const backend = [...permisos_devolucion(), ...permisos_adjunto_firma()].filter((row) =>
			grupos.has(row.group_id),
		);
		const nucleo = DEVOLUCIONES_ACCESS_RIGHTS.filter(
			(row) => row.model_id === 'DeliveryReturn' || row.model_id === 'AttachmentManagement',
		);
		expect(nucleo.map(pick)).toEqual(backend.map(pick));
		const parsed = parse_module_data_file(
			join(import.meta.dir, '../../../seed-src/components/user-group/module.data.ts'),
		);
		const ubicacion = parsed.find(
			(row) => row.doc._ref === 'almacen-access-rights-inventory-internal-location',
		);
		expect(ubicacion).toBeTruthy();
		const fila = DEVOLUCIONES_ACCESS_RIGHTS.find(
			(row) => row._ref === 'almacen-access-rights-inventory-internal-location',
		);
		expect(pick(fila ?? {})).toEqual(pick(ubicacion?.doc ?? {}));
		expect(fila?.is_active).toBe(true);
		const bultos = parse_module_data_file(
			join(import.meta.dir, '../../../seed-src/components/delivery-package/module.data.ts'),
		);
		const carga_almacen = DEVOLUCIONES_ACCESS_RIGHTS.filter(
			(row) =>
				row.group_id === 'user-group-almacen' &&
				['DeliveryPackage', 'DeliveryRoute', 'Vehicle'].includes(row.model_id),
		);
		expect(carga_almacen).toHaveLength(3);
		for (const row of carga_almacen) {
			const backend = bultos.find((item) => item.doc._ref === row._ref);
			expect(pick(row)).toEqual(pick(backend?.doc ?? {}));
		}
		const vehiculo_choferes = DEVOLUCIONES_ACCESS_RIGHTS.find(
			(row) => row._ref === 'vehicle-access-rights-choferes',
		);
		const vehiculo_backend = bultos.find((item) => item.doc._ref === 'vehicle-access-rights-choferes');
		expect(pick(vehiculo_choferes ?? {})).toEqual(pick(vehiculo_backend?.doc ?? {}));
		expect(vehiculo_choferes?.allow_read).toBe(true);
		expect(
			vehiculo_choferes?.allow_create ||
				vehiculo_choferes?.allow_update ||
				vehiculo_choferes?.allow_delete,
		).toBe(false);
		const plantilla =DEVOLUCIONES_ACCESS_RIGHTS.find(
			(row) => row._ref === 'choferes-access-rights-epson-ticket-template',
		);
		expect(pick(plantilla ?? {})).toEqual(pick(permiso_plantilla_ticket_choferes()));
		expect(plantilla?.is_active).toBe(true);
		const plantilla_vendedores = DEVOLUCIONES_ACCESS_RIGHTS.find(
			(row) => row._ref === 'vendedores-access-rights-epson-ticket-template',
		);
		expect(pick(plantilla_vendedores ?? {})).toEqual(pick(permiso_plantilla_ticket_offline()));
		expect(plantilla_vendedores?.is_active).toBe(true);
		const regla = DEVOLUCIONES_RECORD_RULES[0];
		expect(pick(regla ?? {})).toEqual(pick(regla_plantilla_ticket_offline()));
		expect(regla?.is_active).toBe(true);
		expect(regla?.domain).toBe(regla_plantilla_ticket_offline().domain);
	});

	test('una base con las 29 filas previas sólo inserta vendedores-access-rights-epson-ticket-template', async () => {
		const previas = DEVOLUCIONES_ACCESS_RIGHTS.filter(
			(row) => row._ref !== 'vendedores-access-rights-epson-ticket-template',
		);
		const store = base({ rights: previas, rules: false });
		const result = await ensure_devoluciones_access(store);
		expect(previas).toHaveLength(29);
		expect(result.rights).toEqual(['vendedores-access-rights-epson-ticket-template']);
		expect(result.rules).toEqual([]);
		expect(
			store.inserts
				.filter((call) => call.resource === 'access-rights')
				.map((call) => call.doc._ref),
		).toEqual(['vendedores-access-rights-epson-ticket-template']);
	});

	test('sin record-rules no inserta reglas', async () => {
		const store = base({ rules: false });
		const result = await ensure_devoluciones_access(store);
		expect(result.rules).toEqual([]);
		expect(store.data['record-rules']).toBeUndefined();
		expect(store.inserts.filter((call) => call.resource === 'record-rules')).toEqual([]);
	});

	test('no pisa una record-rule existente con el mismo _ref', async () => {
		const previa: Row = {
			_id: 'rr-offline',
			_ref: 'vendedores-record-rule-epson-offline-order',
			name: 'vieja',
			description: 'distinta',
			domain: '{"template_key":"OTRA"}',
			is_active: false,
			allow_read: false,
		};
		const store = base({ rules: [previa] });
		const result = await ensure_devoluciones_access(store);
		expect(result.rules).toEqual([]);
		const reglas = store.data['record-rules']?.filter(
			(row) => row._ref === 'vendedores-record-rule-epson-offline-order',
		);
		expect(reglas).toHaveLength(1);
		expect(reglas?.[0]).toMatchObject({
			name: 'vieja',
			description: 'distinta',
			domain: '{"template_key":"OTRA"}',
			is_active: false,
			allow_read: false,
		});
		expect(store.inserts.filter((call) => call.resource === 'record-rules')).toEqual([]);
	});

	test('Almacén lee rutas y vehículos y carga bultos, sin más', async () => {
		const store = base();
		const usuario: Row = { _id: 'u-almacen', name: 'E2E Almacen', email: 'e2e.almacen@test.local' };
		const grupo = store.data['user-group']?.find((row) => row._ref === 'user-group-almacen');
		if (grupo) grupo.user_ids = [usuario._id];
		await ensure_devoluciones_access(store);
		const permitido = [
			['delivery-route', 'GET'],
			['vehicle', 'GET'],
			['delivery-package', 'GET'],
			['delivery-package', 'PUT'],
		] as const;
		for (const [resource, method] of permitido) {
			await assert_http_access(store, usuario, resource, method);
		}
		const negado = [
			['delivery-route', 'POST'],
			['delivery-route', 'PUT'],
			['delivery-route', 'DELETE'],
			['vehicle', 'POST'],
			['vehicle', 'PUT'],
			['vehicle', 'DELETE'],
			['delivery-package', 'POST'],
			['delivery-package', 'DELETE'],
		] as const;
		for (const [resource, method] of negado) {
			await expect(assert_http_access(store, usuario, resource, method)).rejects.toBeInstanceOf(
				HttpAccessDeniedError,
			);
		}
	});

	test('un fallo de esta siembra no tumba el resto', () => {
		const src = readFileSync(new URL('./configuration-seed-sync.ts', import.meta.url), 'utf8');
		const reuniones = src.indexOf('await ensure_reuniones_menu(store)');
		const devoluciones = src.indexOf('await ensure_devoluciones_access(store)');
		const subjects = src.indexOf('await ensure_installed_subject_menus(');
		expect(reuniones).toBeGreaterThan(-1);
		expect(devoluciones).toBeGreaterThan(reuniones);
		expect(subjects).toBeGreaterThan(devoluciones);
		const between = src.slice(reuniones, subjects);
		expect(between).toContain('try {');
		expect(between).toContain('console.warn');
		expect(between).toContain('No se pudieron sembrar los permisos de Devoluciones');
	});
});

test('Ventas, Almacén, Surtidores, Logística y Gerencia leen las plantillas Epson y ZPL', () => {
	for (const slug of ['ventas', 'almacen', 'surtidores', 'logistica', 'gerencia-general']) {
		for (const modelo of ['epson-ticket-template', 'zpl-management']) {
			const fila = DEVOLUCIONES_ACCESS_RIGHTS.find((row) => row._ref === `${slug}-access-rights-${modelo}`);
			expect(fila?.group_id).toBe(`user-group-${slug}`);
			expect(fila?.allow_read).toBe(true);
			expect(fila?.allow_create || fila?.allow_update || fila?.allow_delete).toBe(false);
		}
	}
});

test('Gerencia General lee lo que piden Reportes comerciales y el padrón de vehículos', () => {
	for (const slug of ['pos-tickets', 'supplier-invoice', 'inventory-stock-quant', 'vehicle']) {
		const fila = DEVOLUCIONES_ACCESS_RIGHTS.find((row) => row._ref === `gerencia-general-access-rights-${slug}`);
		expect(fila?.group_id).toBe('user-group-gerencia-general');
		expect(fila?.allow_read).toBe(true);
		expect(fila?.allow_create || fila?.allow_update || fila?.allow_delete).toBe(false);
	}
});

test('#286: Almacén busca productos (GET /api/products) sin poder escribirlos', async () => {
	const store = base();
	const usuario: Row = { _id: 'u-almacen', name: 'IA Almacén', email: 'ia.almacen@qa.imperium.test' };
	const grupo = store.data['user-group']?.find((row) => row._ref === 'user-group-almacen');
	if (grupo) grupo.user_ids = [usuario._id];
	await expect(assert_http_access(store, usuario, 'products', 'GET')).rejects.toBeInstanceOf(
		HttpAccessDeniedError,
	);
	await ensure_devoluciones_access(store);
	await assert_http_access(store, usuario, 'products', 'GET');
	for (const method of ['POST', 'PUT', 'DELETE'] as const) {
		await expect(assert_http_access(store, usuario, 'products', method)).rejects.toBeInstanceOf(
			HttpAccessDeniedError,
		);
	}
	const backend = parse_module_data_file(
		join(import.meta.dir, '../../../seed-src/components/user-group/module.data.ts'),
	).find((row) => row.doc._ref === 'almacen-access-rights-products');
	const fila = DEVOLUCIONES_ACCESS_RIGHTS.find((row) => row._ref === 'almacen-access-rights-products');
	expect(pick(fila ?? {})).toEqual(pick(backend?.doc ?? {}));
});

test('#205: Choferes leen Vehicle en la cola Salir y no pueden escribirlo', async () => {
	const store = base();
	const usuario: Row = { _id: 'u-chofer', name: 'E2E Chofer', email: 'e2e.chofer@test.local' };
	const grupo = store.data['user-group']?.find((row) => row._ref === 'user-group-choferes');
	if (grupo) grupo.user_ids = [usuario._id];
	await expect(assert_http_access(store, usuario, 'vehicle', 'GET')).rejects.toBeInstanceOf(
		HttpAccessDeniedError,
	);
	await ensure_devoluciones_access(store);
	await assert_http_access(store, usuario, 'vehicle', 'GET');
	for (const method of ['POST', 'PUT', 'DELETE'] as const) {
		await expect(assert_http_access(store, usuario, 'vehicle', method)).rejects.toBeInstanceOf(
			HttpAccessDeniedError,
		);
	}
	const fila = store.data['access-rights']?.find((row) => row._ref === 'vehicle-access-rights-choferes');
	expect(fila).toMatchObject({
		model_id: 'Vehicle',
		group_id: 'user-group-choferes',
		allow_read: true,
		allow_create: false,
		allow_update: false,
		allow_delete: false,
		is_active: true,
	});
});

test('#205: una base que ya tiene el resto sólo inserta vehicle-access-rights-choferes', async () => {
	const previas = DEVOLUCIONES_ACCESS_RIGHTS.filter((row) => row._ref !== 'vehicle-access-rights-choferes');
	const store = base({ rights: previas, rules: false });
	const result = await ensure_devoluciones_access(store);
	expect(previas).toHaveLength(DEVOLUCIONES_ACCESS_RIGHTS.length - 1);
	expect(result.rights).toEqual(['vehicle-access-rights-choferes']);
	expect(
		store.inserts
			.filter((call) => call.resource === 'access-rights')
			.map((call) => call.doc._ref),
	).toEqual(['vehicle-access-rights-choferes']);
	expect(store.inserts.find((call) => call.doc._ref === 'vehicle-access-rights-choferes')?.doc).toMatchObject({
		allow_read: true,
		allow_create: false,
		allow_update: false,
		allow_delete: false,
	});
});

test('#205: una fila manual de Vehicle para Choferes con otro _ref no se pisa', async () => {
	const manual: Row = {
		_id: 'ar-vehicle-manual',
		_ref: 'vehicle-choferes-alta-manual',
		name: 'Vehículos chofer (manual)',
		description: 'Alta a mano',
		model_id: 'Vehicle',
		group_id: 'g-choferes',
		allow_read: true,
		allow_create: false,
		allow_update: false,
		allow_delete: false,
		is_active: true,
	};
	const store = base({ rights: [manual] });
	const usuario: Row = { _id: 'u-chofer', name: 'E2E Chofer', email: 'e2e.chofer@test.local' };
	const grupo = store.data['user-group']?.find((row) => row._ref === 'user-group-choferes');
	if (grupo) grupo.user_ids = [usuario._id];
	const result = await ensure_devoluciones_access(store);
	expect(result.rights).toContain('vehicle-access-rights-choferes');
	expect(store.data['access-rights']?.find((row) => row._id === 'ar-vehicle-manual')).toMatchObject({
		_ref: 'vehicle-choferes-alta-manual',
		name: 'Vehículos chofer (manual)',
		description: 'Alta a mano',
		model_id: 'Vehicle',
		group_id: 'g-choferes',
		allow_read: true,
		allow_create: false,
		allow_update: false,
		allow_delete: false,
		is_active: true,
	});
	const canon = store.data['access-rights']?.filter((row) => row._ref === 'vehicle-access-rights-choferes');
	expect(canon).toHaveLength(1);
	expect(canon?.[0]).toMatchObject({
		allow_read: true,
		allow_create: false,
		allow_update: false,
		allow_delete: false,
		is_active: true,
	});
	await assert_http_access(store, usuario, 'vehicle', 'GET');
	for (const method of ['POST', 'PUT', 'DELETE'] as const) {
		await expect(assert_http_access(store, usuario, 'vehicle', method)).rejects.toBeInstanceOf(
			HttpAccessDeniedError,
		);
	}
	store.inserts.length = 0;
	const second = await ensure_devoluciones_access(store);
	expect(second.rights).toEqual([]);
	expect(store.inserts.filter((call) => call.resource === 'access-rights')).toEqual([]);
	expect(
		store.data['access-rights']?.filter(
			(row) =>
				row.model_id === 'Vehicle' &&
				(row.group_id === 'user-group-choferes' || row.group_id === 'g-choferes'),
		),
	).toHaveLength(2);
});

test('#205: un duplicado con otro _ref conserva la escritura manual y la fila nueva no la concede', async () => {
	const manual: Row = {
		_id: 'ar-vehicle-manual-write',
		_ref: 'vehicle-choferes-alta-manual',
		name: 'manual',
		model_id: 'Vehicle',
		group_id: 'user-group-choferes',
		allow_read: true,
		allow_create: false,
		allow_update: true,
		allow_delete: false,
		is_active: true,
	};
	const store = base({ rights: [manual] });
	const usuario: Row = { _id: 'u-chofer', name: 'E2E Chofer', email: 'e2e.chofer@test.local' };
	const grupo = store.data['user-group']?.find((row) => row._ref === 'user-group-choferes');
	if (grupo) grupo.user_ids = [usuario._id];
	await ensure_devoluciones_access(store);
	expect(store.data['access-rights']?.find((row) => row._id === 'ar-vehicle-manual-write')).toMatchObject({
		allow_read: true,
		allow_create: false,
		allow_update: true,
		allow_delete: false,
	});
	expect(store.data['access-rights']?.find((row) => row._ref === 'vehicle-access-rights-choferes')).toMatchObject({
		allow_read: true,
		allow_create: false,
		allow_update: false,
		allow_delete: false,
	});
	await assert_http_access(store, usuario, 'vehicle', 'GET');
	await assert_http_access(store, usuario, 'vehicle', 'PUT');
	for (const method of ['POST', 'DELETE'] as const) {
		await expect(assert_http_access(store, usuario, 'vehicle', method)).rejects.toBeInstanceOf(
			HttpAccessDeniedError,
		);
	}
});

test('#205: el _ref canónico de Vehicle|Choferes ya presente no se reescribe', async () => {
	const previa: Row = {
		_id: 'ar-vehicle-canon',
		_ref: 'vehicle-access-rights-choferes',
		name: 'viejo',
		description: 'distinto',
		model_id: 'Vehicle',
		group_id: 'user-group-choferes',
		allow_read: true,
		allow_create: true,
		allow_update: true,
		allow_delete: true,
		is_active: false,
	};
	const store = base({ rights: [previa] });
	const result = await ensure_devoluciones_access(store);
	expect(result.rights).not.toContain('vehicle-access-rights-choferes');
	const rows = store.data['access-rights']?.filter((row) => row._ref === 'vehicle-access-rights-choferes');
	expect(rows).toHaveLength(1);
	expect(rows?.[0]).toMatchObject({
		name: 'viejo',
		description: 'distinto',
		allow_read: true,
		allow_create: true,
		allow_update: true,
		allow_delete: true,
		is_active: false,
	});
	expect(store.updates.filter((call) => call.resource === 'access-rights')).toEqual([]);
});

test('#286: Gerencia General lee existencias y vehículos tras la siembra', async () => {
	const store = base({
		groups: [{ _id: 'g-gerencia', _ref: 'user-group-gerencia-general', name: 'Gerencia General', menus_ids: [] }],
	});
	const usuario: Row = { _id: 'u-gerencia', name: 'IA Gerencia', email: 'ia.gerencia@qa.imperium.test' };
	const grupo = store.data['user-group']?.find((row) => row._ref === 'user-group-gerencia-general');
	if (grupo) grupo.user_ids = [usuario._id];
	await ensure_devoluciones_access(store);
	for (const resource of ['inventory-stock-quant', 'vehicle']) {
		await assert_http_access(store, usuario, resource, 'GET');
		await expect(assert_http_access(store, usuario, resource, 'PUT')).rejects.toBeInstanceOf(
			HttpAccessDeniedError,
		);
	}
});
