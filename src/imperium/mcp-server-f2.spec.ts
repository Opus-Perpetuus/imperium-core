import { createHash } from 'node:crypto';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { bind_cli_user_lookup } from './auth.ts';
import * as crud from './crud.ts';
import type { ImperiumDoc } from './envelope.ts';
import { record_document_history } from './history.ts';
import { handle_mcp_agent } from './mcp-agent.ts';
import { handle_mcp } from './mcp-server.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc & { _id: string };

const USER: Row = { _id: 'u1', name: 'Ana', email: 'ana@test', is_active: true };

const READ_TOOLS = ['imperium_ver', 'imperium_contar', 'imperium_estadisticas', 'imperium_historial'];
const WRITE_TOOLS = ['imperium_crear', 'imperium_editar', 'imperium_comentar'];

type Perms = { read?: boolean; create?: boolean; update?: boolean };

type WorldOpts = {
	scopes?: unknown;
	nota?: Perms;
	gasto?: Perms;
	rules?: boolean;
};

function token_of(label: string): string {
	return `isic_${label}_${'b'.repeat(24)}`;
}

function loc_of(resource: string) {
	return {
		resource,
		collection: resource,
		name: resource,
		columns: [],
		slug: 'base',
		technical_id: 't',
		table: resource,
	};
}

function matches(row: ImperiumDoc, match: unknown): boolean {
	if (!match || typeof match !== 'object') return true;
	return Object.entries(match as Record<string, unknown>).every(([key, cond]) => {
		if (key === '$and') return (cond as unknown[]).every((part) => matches(row, part));
		if (key === '$or') return (cond as unknown[]).some((part) => matches(row, part));
		if (key === '$nor') return !(cond as unknown[]).some((part) => matches(row, part));
		const value = row[key];
		if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
			const ops = cond as Record<string, unknown>;
			if ('$exists' in ops) return (value !== undefined && value !== null) === Boolean(ops.$exists);
			if ('$regex' in ops) return value != null && new RegExp(String(ops.$regex)).test(String(value));
			if ('$nin' in ops) return !(ops.$nin as unknown[]).includes(value);
			if ('$in' in ops) return (ops.$in as unknown[]).includes(value);
			if ('$ne' in ops) return value !== ops.$ne;
		}
		return value === cond;
	});
}

function memory_store(seed: Record<string, Row[]>, locs: string[]) {
	const data: Record<string, Row[]> = Object.fromEntries(
		Object.entries(seed).map(([key, rows]) => [key, rows.map((row) => structuredClone(row))]),
	);
	let n = 0;
	const rows_of = (resource: string) => (data[resource] ??= []);
	const store = {
		data,
		all_locs: locs.map(loc_of),
		has: (resource: string) => Object.hasOwn(data, resource),
		is_model_installed: () => true,
		is_resource_installed: () => true,
		available_mongoose_models: () => [],
		resource_for_model: (model: string) => locs.find((resource) => resource === model.toLowerCase()) ?? null,
		loc: loc_of,
		field_refs: () => ({}),
		async find_where(resource: string, where: Record<string, unknown>) {
			return rows_of(resource).find((row) => matches(row, where)) ?? null;
		},
		async find_id(resource: string, id: string) {
			return rows_of(resource).find((row) => row._id === id) ?? null;
		},
		async populate_docs(_resource: string, docs: ImperiumDoc[]) {
			return docs;
		},
		async insert(resource: string, doc: ImperiumDoc) {
			n += 1;
			const row = { is_active: true, ...doc, _id: `${resource}-${n}` } as Row;
			rows_of(resource).push(row);
			await record_document_history(store as never, resource, null, row).catch(() => undefined);
			return { ...row };
		},
		async update(resource: string, id: string, patch: ImperiumDoc) {
			const row = rows_of(resource).find((item) => item._id === id);
			if (!row) return null;
			const before = { ...row };
			Object.assign(row, patch);
			await record_document_history(store as never, resource, before, row).catch(() => undefined);
			return { ...row };
		},
		async *scan(resource: string, opts?: { include_inactive?: boolean; mongo_match?: unknown }) {
			yield rows_of(resource).filter(
				(row) => (opts?.include_inactive || row.is_active !== false) && matches(row, opts?.mongo_match),
			);
		},
		async find_many(
			resource: string,
			query: {
				q?: string;
				skip?: number;
				take?: number;
				ids?: string[];
				where?: Record<string, unknown>;
				mongo_match?: unknown;
				include_inactive?: boolean;
			},
		) {
			let rows = rows_of(resource).filter(
				(row) =>
					(query.include_inactive || row.is_active !== false) &&
					matches(row, query.mongo_match) &&
					matches(row, query.where) &&
					(!query.ids || query.ids.includes(row._id)),
			);
			const q = String(query.q ?? '').toLowerCase();
			if (q) rows = rows.filter((row) => String(row.name ?? '').toLowerCase().includes(q));
			const skip = query.skip ?? 0;
			return { rows: rows.slice(skip, skip + (query.take ?? rows.length)), total: rows.length };
		},
		async stats(resource: string, _url: URL, match: unknown) {
			const rows = rows_of(resource).filter((row) => row.is_active !== false && matches(row, match));
			return { total: rows.length };
		},
	};
	return store as unknown as ImperiumStore & { data: Record<string, Row[]> };
}

function right(id: string, model_id: string, perms: Perms): Row {
	return {
		_id: id,
		model_id,
		group_id: 'g1',
		allow_read: Boolean(perms.read),
		allow_create: Boolean(perms.create),
		allow_update: Boolean(perms.update),
	};
}

function world(plaintext: string, opts: WorldOpts = {}) {
	const rights: Row[] = [
		{
			_id: 'ar-mcp',
			model_id: 'McpAgent',
			group_id: 'g1',
			allow_read: true,
			allow_create: true,
			allow_update: true,
			allow_delete: true,
		},
	];
	if (opts.nota) rights.push(right('ar-nota', 'Nota', opts.nota));
	if (opts.gasto) rights.push(right('ar-gasto', 'Gasto', opts.gasto));
	const token: Row = {
		_id: 'tok1',
		user_id: USER._id,
		token_hash: createHash('sha256').update(plaintext).digest('hex'),
		token_prefix: plaintext.slice(0, 12),
		is_active: true,
	};
	if (opts.scopes !== undefined) token.scopes = opts.scopes;
	return memory_store(
		{
			user: [USER],
			'mcp-user-token': [token],
			'user-group': [
				{
					_id: 'g1',
					name: 'Asistente',
					user_ids: [USER._id],
					access_rights_ids: rights.map((row) => row._id),
					record_rules_ids: opts.rules ? ['rr1'] : [],
				},
			],
			'access-rights': rights,
			'record-rules': opts.rules
				? [
						{
							_id: 'rr1',
							name: 'Solo las mías',
							model_id: 'Nota',
							group_id: 'g1',
							allow_read: true,
							allow_update: true,
							domain: { created_by: '$current_user_id' },
						},
					]
				: [],
			nota: [
				{
					_id: 'n1',
					name: 'Nota propia',
					created_by: USER._id,
					password: 'sekret-f2',
					search_field: 'indice-interno',
					_ref: 'ref-interna',
					__v: 3,
					is_active: true,
				},
				{ _id: 'n2', name: 'Nota ajena', created_by: 'otro', is_active: true },
			],
			gasto: [{ _id: 'g-1', name: 'Gasolina', is_active: true }],
			secreto: [{ _id: 's1', name: 'Clave maestra', is_active: true }],
			'document-change-history': [
				{
					_id: 'h-cambio',
					documentId: 'n1',
					modelName: 'nota',
					actionName: 'nota actualizado',
					is_active: true,
				},
				{
					_id: 'h-chat',
					documentId: 'n1',
					modelName: 'messages',
					comment: 'texto privado del chat',
					is_active: true,
				},
			],
			'debug-log': [],
		},
		['nota', 'gasto', 'secreto', 'mcp-user-token', 'document-change-history'],
	);
}

type Rpc = {
	status: number;
	body: {
		error?: { code?: number; message?: string } | string;
		result?: {
			tools?: Array<{
				name: string;
				inputSchema?: { properties?: Record<string, { enum?: string[] }>; required?: string[] };
			}>;
			content?: Array<{ text?: string }>;
			isError?: boolean;
		};
	} | null;
};

async function rpc(store: ImperiumStore, plaintext: string, method: string, params?: unknown): Promise<Rpc> {
	const req = new Request('http://127.0.0.1:3100/api/mcp', {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${plaintext}` },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params ?? {} }),
	});
	const res = await handle_mcp(store, req, new URL(req.url));
	const text = await res.text();
	return { status: res.status, body: text ? (JSON.parse(text) as Rpc['body']) : null };
}

async function tools(store: ImperiumStore, plaintext: string) {
	return (await rpc(store, plaintext, 'tools/list')).body?.result?.tools ?? [];
}

async function call(store: ImperiumStore, plaintext: string, name: string, args: Record<string, unknown>) {
	const res = await rpc(store, plaintext, 'tools/call', { name, arguments: args });
	const text = res.body?.result?.content?.[0]?.text ?? '';
	let payload: unknown = text;
	try {
		payload = JSON.parse(text);
	} catch {
		/* mensaje de error en texto */
	}
	return { res, text, payload, is_error: res.body?.result?.isError, code: (res.body?.error as { code?: number })?.code };
}

function crud_spy() {
	return spyOn(crud, 'handle_crud');
}

function crud_calls(spy: ReturnType<typeof crud_spy>) {
	return spy.mock.calls.map((args) => ({ method: (args[1] as Request).method, resource: String(args[3]) }));
}

let spy: ReturnType<typeof crud_spy> | null = null;
afterEach(() => {
	spy?.mockRestore();
	spy = null;
	bind_cli_user_lookup(null);
});

describe('MCP F2: lectura', () => {
	test('las herramientas de lectura enumeran solo modelos legibles, sin FORBIDDEN', async () => {
		const tok = token_of('lee');
		const store = world(tok, { nota: { read: true }, gasto: { read: true } });
		const listed = await tools(store, tok);
		const names = listed.map((tool) => tool.name);
		for (const name of READ_TOOLS) expect(names).toContain(name);
		for (const name of READ_TOOLS) {
			const tool = listed.find((item) => item.name === name);
			expect(tool?.inputSchema?.properties?.modelo?.enum).toEqual(['Gasto', 'Nota']);
		}
		for (const name of WRITE_TOOLS) expect(names).not.toContain(name);
	});

	test('sin ningún modelo legible no aparecen y llamarlas es error', async () => {
		const tok = token_of('nada');
		const store = world(tok);
		const names = (await tools(store, tok)).map((tool) => tool.name);
		for (const name of READ_TOOLS) expect(names).not.toContain(name);
		const called = await call(store, tok, 'imperium_ver', { modelo: 'Nota', id: 'n1' });
		expect(called.code).toBe(-32602);
		expect(called.text).not.toContain('Nota propia');
	});

	test('detalle sin campos SENSITIVE ni INTERNAL', async () => {
		const tok = token_of('ver');
		const store = world(tok, { nota: { read: true } });
		const { is_error, payload, text } = await call(store, tok, 'imperium_ver', { modelo: 'Nota', id: 'n1' });
		expect(is_error).toBe(false);
		expect(payload).toMatchObject({ _id: 'n1', name: 'Nota propia' });
		for (const hidden of ['sekret-f2', 'indice-interno', 'ref-interna', 'created_by', '__v', 'is_active']) {
			expect(text).not.toContain(hidden);
		}
	});

	test('conteo, estadísticas e historial respetan las record-rules y el historial no trae chat', async () => {
		const tok = token_of('reglas');
		const store = world(tok, { nota: { read: true }, rules: true });
		const contar = await call(store, tok, 'imperium_contar', { modelo: 'Nota' });
		expect(contar.is_error).toBe(false);
		expect(contar.payload).toMatchObject({ total: 1 });
		const stats = await call(store, tok, 'imperium_estadisticas', { modelo: 'Nota' });
		expect(stats.is_error).toBe(false);
		expect(stats.payload).toMatchObject({ total: 1 });
		const historial = await call(store, tok, 'imperium_historial', { modelo: 'Nota', id: 'n1' });
		expect(historial.is_error).toBe(false);
		expect(historial.text).toContain('h-cambio');
		expect(historial.text).not.toContain('texto privado del chat');
	});

	test('un registro fuera de las record-rules no se devuelve', async () => {
		const tok = token_of('fuera');
		const store = world(tok, { nota: { read: true }, rules: true });
		for (const name of ['imperium_ver', 'imperium_historial']) {
			const called = await call(store, tok, name, { modelo: 'Nota', id: 'n2' });
			expect(called.is_error).toBe(true);
			expect(called.text).toContain('no encontrado');
			expect(called.text).not.toContain('Nota ajena');
		}
	});

	test('un modelo sin permiso o prohibido se rechaza aunque el cliente lo invente', async () => {
		const tok = token_of('ajeno');
		const store = world(tok, { nota: { read: true } });
		for (const modelo of ['Secreto', 'secreto', 'McpUserToken', 'mcp-user-token', 'Gasto']) {
			for (const name of READ_TOOLS) {
				const called = await call(store, tok, name, { modelo, id: 's1' });
				expect(called.is_error).toBe(true);
				expect(called.text).not.toContain('Clave maestra');
				expect(called.text).not.toContain('token_hash');
			}
		}
	});
});

describe('MCP F2: escritura con mcp:write', () => {
	test('aparecen alta, edición y comentario, y ninguna de borrado', async () => {
		const tok = token_of('escribe');
		const store = world(tok, {
			scopes: ['mcp:read', 'mcp:write'],
			nota: { read: true, create: true, update: true },
			gasto: { read: true },
		});
		const listed = await tools(store, tok);
		const names = listed.map((tool) => tool.name);
		for (const name of WRITE_TOOLS) expect(names).toContain(name);
		expect(names.some((name) => /borrar|eliminar|delete|remove|destroy/i.test(name))).toBe(false);
		const enum_of = (name: string) =>
			listed.find((tool) => tool.name === name)?.inputSchema?.properties?.modelo?.enum;
		expect(enum_of('imperium_crear')).toEqual(['Nota']);
		expect(enum_of('imperium_editar')).toEqual(['Nota']);
		expect(enum_of('imperium_comentar')).toEqual(['Gasto', 'Nota']);
	});

	test('el alta pasa por crud_write, limpia campos y deja historial con el usuario del token', async () => {
		const tok = token_of('alta');
		const store = world(tok, { scopes: ['mcp:read', 'mcp:write'], nota: { read: true, create: true } });
		spy = crud_spy();
		const called = await call(store, tok, 'imperium_crear', {
			modelo: 'Nota',
			valores: { name: 'Nota nueva', password: 'x', _id: 'forzado', created_by: 'otro' },
		});
		expect(called.is_error).toBe(false);
		expect(crud_calls(spy)).toEqual([{ method: 'POST', resource: 'nota' }]);
		const created = store.data.nota!.find((row) => row.name === 'Nota nueva');
		expect(created).toBeDefined();
		expect(created?._id).not.toBe('forzado');
		expect(created?.password).toBeUndefined();
		expect(created?.created_by).toBe(USER._id);
		const history = store.data['document-change-history']!.find((row) => row.documentId === created?._id);
		expect(history).toMatchObject({
			actor: { _id: USER._id },
			request: { method: 'POST', userAgent: 'mcp-agent' },
		});
	});

	test('la edición pasa por crud_write con las comprobaciones de update_record', async () => {
		const tok = token_of('edita');
		const store = world(tok, {
			scopes: ['mcp:read', 'mcp:write'],
			nota: { read: true, update: true },
			rules: true,
		});
		spy = crud_spy();
		const called = await call(store, tok, 'imperium_editar', {
			modelo: 'Nota',
			id: 'n1',
			valores: { name: 'Nota corregida', password: 'nueva' },
		});
		expect(called.is_error).toBe(false);
		expect(crud_calls(spy)).toEqual([{ method: 'PATCH', resource: 'nota' }]);
		const row = store.data.nota!.find((item) => item._id === 'n1');
		expect(row?.name).toBe('Nota corregida');
		expect(row?.password).toBe('sekret-f2');
		const history = store.data['document-change-history']!.find(
			(item) => item.documentId === 'n1' && item.request,
		);
		expect(history).toMatchObject({ actor: { _id: USER._id }, request: { method: 'PATCH' } });

		const ajena = await call(store, tok, 'imperium_editar', { modelo: 'Nota', id: 'n2', valores: { name: 'X' } });
		expect(ajena.is_error).toBe(true);
		const missing = await call(store, tok, 'imperium_editar', { modelo: 'Nota', id: 'no-existe', valores: { name: 'X' } });
		expect(missing.is_error).toBe(true);
		expect(crud_calls(spy)).toHaveLength(1);
		expect(store.data.nota!.find((item) => item._id === 'n2')?.name).toBe('Nota ajena');
	});

	test('el comentario pasa por crud_write sobre el historial del registro', async () => {
		const tok = token_of('comenta');
		const store = world(tok, { scopes: ['mcp:read', 'mcp:write'], nota: { read: true }, rules: true });
		spy = crud_spy();
		const called = await call(store, tok, 'imperium_comentar', {
			modelo: 'Nota',
			id: 'n1',
			comentario: '  Revisado por el asistente  ',
		});
		expect(called.is_error).toBe(false);
		expect(crud_calls(spy)).toEqual([{ method: 'POST', resource: 'document-change-history' }]);
		const comment = store.data['document-change-history']!.find((row) => row.entryType === 'comment');
		expect(comment).toMatchObject({
			comment: 'Revisado por el asistente',
			documentId: 'n1',
			modelName: 'Nota',
			operationType: 'comment',
			created_by: USER._id,
		});
		const ajena = await call(store, tok, 'imperium_comentar', { modelo: 'Nota', id: 'n2', comentario: 'hola' });
		expect(ajena.is_error).toBe(true);
		const vacio = await call(store, tok, 'imperium_comentar', { modelo: 'Nota', id: 'n1', comentario: '  ' });
		expect(vacio.is_error).toBe(true);
		expect(crud_calls(spy)).toHaveLength(1);
	});

	test('con mcp:write pero sin permiso de crear o editar en el modelo, se rechaza sin escribir', async () => {
		const tok = token_of('acl');
		const store = world(tok, {
			scopes: ['mcp:read', 'mcp:write'],
			nota: { read: true, create: true },
			gasto: { read: true },
		});
		const names = (await tools(store, tok)).map((tool) => tool.name);
		expect(names).toContain('imperium_crear');
		expect(names).not.toContain('imperium_editar');
		spy = crud_spy();
		const before = structuredClone(store.data);
		const crear = await call(store, tok, 'imperium_crear', { modelo: 'Gasto', valores: { name: 'Hotel' } });
		expect(crear.is_error).toBe(true);
		const editar = await call(store, tok, 'imperium_editar', { modelo: 'Nota', id: 'n1', valores: { name: 'X' } });
		expect(editar.code).toBe(-32602);
		expect(crud_calls(spy)).toEqual([]);
		expect(store.data.gasto).toEqual(before.gasto!);
		expect(store.data.nota).toEqual(before.nota!);
	});
});

describe('MCP F2: tokens sin mcp:write', () => {
	for (const [label, scopes] of [
		['sin scopes (legado)', undefined],
		['solo lectura', ['mcp:read']],
		['scopes vacío', []],
		['scopes inválido', 'mcp:write'],
	] as const) {
		test(`${label}: escritura oculta y rechazada sin escribir`, async () => {
			const tok = token_of(`ro${label.length}`);
			const logs: Row[] = [];
			const store = world(tok, { scopes, nota: { read: true, create: true, update: true } });
			const names = (await tools(store, tok)).map((tool) => tool.name);
			for (const name of WRITE_TOOLS) expect(names).not.toContain(name);
			for (const name of READ_TOOLS) expect(names).toContain(name);
			spy = crud_spy();
			const before = structuredClone(store.data.nota);
			const history_before = store.data['document-change-history']!.length;
			for (const [name, args] of [
				['imperium_crear', { modelo: 'Nota', valores: { name: 'Intrusa' } }],
				['imperium_editar', { modelo: 'Nota', id: 'n1', valores: { name: 'Intrusa' } }],
				['imperium_comentar', { modelo: 'Nota', id: 'n1', comentario: 'Intrusa' }],
			] as const) {
				const called = await call(store, tok, name, args);
				expect(called.code).toBe(-32602);
			}
			expect(crud_calls(spy)).toEqual([]);
			expect(store.data.nota).toEqual(before!);
			expect(store.data['document-change-history']!).toHaveLength(history_before);
			logs.push(...store.data['debug-log']!);
			const lines = logs.map((row) => String(row.message ?? '')).join('\n');
			expect(lines).toContain('herramienta=imperium_crear');
			expect(lines).toContain('resultado=sin_alcance');
			expect(lines).not.toContain(tok.slice(12));
		});
	}
});

describe('MCP F2: alcances al generar, rotar y consultar el token', () => {
	async function session(store: ImperiumStore, method: string, path: string, body?: unknown) {
		bind_cli_user_lookup(async () => USER);
		const url = new URL(`http://core/api/mcp-agent${path}`);
		const req = new Request(url, {
			method,
			headers: { 'content-type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const res = await handle_mcp_agent(store, {} as Bun.SQL, req, url);
		return (await res.json()) as { data: Array<Record<string, unknown>> };
	}

	test('sin pedir escritura solo mcp:read; pidiéndola mcp:read y mcp:write; status los devuelve', async () => {
		const store = world(token_of('legado'), { nota: { read: true } });

		const legado = await session(store, 'GET', '/token/status');
		expect(legado.data[0]).toMatchObject({ has_token: true, scopes: ['mcp:read'] });

		const generado = await session(store, 'POST', '/token/generate', {});
		expect(generado.data[0]?.scopes).toEqual(['mcp:read']);
		const plaintext = String(generado.data[0]?.token);
		const activo = store.data['mcp-user-token']!.find((row) => row.is_active !== false && !row.revoked_at);
		expect(activo?.scopes).toEqual(['mcp:read']);
		expect((await session(store, 'GET', '/token/status')).data[0]?.scopes).toEqual(['mcp:read']);
		const lectura = (await tools(store, plaintext)).map((tool) => tool.name);
		expect(lectura).not.toContain('imperium_comentar');

		const rotado = await session(store, 'POST', '/token/rotate', { permitir_escritura: true });
		expect(rotado.data[0]?.scopes).toEqual(['mcp:read', 'mcp:write']);
		expect((await session(store, 'GET', '/token/status')).data[0]?.scopes).toEqual(['mcp:read', 'mcp:write']);
		const escritura = (await tools(store, String(rotado.data[0]?.token))).map((tool) => tool.name);
		expect(escritura).toContain('imperium_comentar');

		const texto = await session(store, 'POST', '/token/rotate', { permitir_escritura: 'true' });
		expect(texto.data[0]?.scopes).toEqual(['mcp:read']);
	});
});

describe('MCP F2: /api/mcp-agent/v1 respeta mcp:write', () => {
	async function v1(store: ImperiumStore, plaintext: string, method: string, path: string, body?: unknown) {
		const url = new URL(`http://core/api/mcp-agent/v1${path}`);
		const req = new Request(url, {
			method,
			headers: { 'content-type': 'application/json', authorization: `Bearer ${plaintext}` },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const res = await handle_mcp_agent(store, {} as Bun.SQL, req, url);
		return { status: res.status, body: (await res.json()) as Record<string, unknown> };
	}

	const writes = [
		['POST', '/records/nota', { values: { name: 'Intrusa' } }],
		['PATCH', '/records/nota/n1', { values: { name: 'Intrusa' } }],
		['POST', '/records/nota/n1/comments', { comment_text: 'Intrusa' }],
	] as const;

	for (const [label, scopes] of [
		['sin scopes (legado)', undefined],
		['solo lectura', ['mcp:read']],
		['scopes vacío', []],
		['scopes inválido', 'mcp:write'],
	] as const) {
		test(`${label}: alta, edición y comentario se rechazan sin escribir y la lectura sigue`, async () => {
			const tok = token_of(`v1ro${label.length}`);
			const store = world(tok, { scopes, nota: { read: true, create: true, update: true } });
			spy = crud_spy();
			const before = structuredClone(store.data.nota);
			const history_before = store.data['document-change-history']!.length;
			for (const [method, path, body] of writes) {
				const res = await v1(store, tok, method, path, body);
				expect(res.status).toBe(403);
				expect(JSON.stringify(res.body)).toContain('sin_alcance');
			}
			expect(crud_calls(spy)).toEqual([]);
			expect(store.data.nota).toEqual(before!);
			expect(store.data['document-change-history']!).toHaveLength(history_before);

			const leido = await v1(store, tok, 'GET', '/records/nota/n1');
			expect(leido.status).toBe(200);
			expect(JSON.stringify(leido.body)).toContain('Nota propia');
			expect((await v1(store, tok, 'GET', '/whoami')).status).toBe(200);
			expect((await v1(store, tok, 'POST', '/search', { model: 'nota' })).status).toBe(200);
			expect((await v1(store, tok, 'GET', '/records/nota/n1/history')).status).toBe(200);
		});
	}

	test('con mcp:write da de alta, edita y comenta', async () => {
		const tok = token_of('v1rw');
		const store = world(tok, {
			scopes: ['mcp:read', 'mcp:write'],
			nota: { read: true, create: true, update: true },
		});
		spy = crud_spy();
		for (const [method, path, body] of writes) {
			expect((await v1(store, tok, method, path, body)).status).toBe(200);
		}
		expect(crud_calls(spy)).toEqual([
			{ method: 'POST', resource: 'nota' },
			{ method: 'PATCH', resource: 'nota' },
		]);
		expect(store.data.nota!.filter((row) => row.name === 'Intrusa')).toHaveLength(2);
		expect(store.data['document-change-history']!.some((row) => row.comment === 'Intrusa')).toBe(true);
	});
});
