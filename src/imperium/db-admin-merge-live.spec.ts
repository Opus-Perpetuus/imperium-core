/**
 * Combinar contra un Postgres de verdad (no va en `bun run test`) (#372).
 *
 *   DB_ADMIN_TEST_URL=postgres://imperium:imperium@127.0.0.1:5434/imperium_combinar_prueba \
 *     bun test src/imperium/db-admin-merge-live.spec.ts
 *
 * La base de `DB_ADMIN_TEST_URL` se crea y se destruye aquí: no apuntes a una
 * base con datos (solo BD de prueba). El usuario debe poder crear bases.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create_backup, find_backup } from './db-admin-backup.ts';
import { reset_db_admin_capabilities } from './db-admin-setup.ts';
import { get_task, reset_tasks } from './db-admin-tasks.ts';
import { get_restore, remember_preview, restore_preview } from './db-admin-restore.ts';
import { restore_gate_state } from './db-admin-restore-gate.ts';
import { conflict_id, get_merge_analysis, start_merge, start_merge_analysis, type MergeAnalysis, type MergeResult } from './db-admin-merge.ts';

const URL_BASE = process.env.DB_ADMIN_TEST_URL ?? '';
const suite = URL_BASE ? describe : describe.skip;
const actor = { id: 'prueba', label: 'prueba@imperium', origin: 'session' as const, source_ip: '127.0.0.1' };
const handle = { id: 'h', log: () => undefined };

function db_name(): string {
	return decodeURIComponent(new URL(URL_BASE).pathname.slice(1));
}

function url_for(name: string): string {
	const url = new URL(URL_BASE);
	url.pathname = `/${name}`;
	return url.toString();
}

async function admin<T>(fn: (sql: Bun.SQL) => Promise<T>): Promise<T> {
	const sql = new Bun.SQL(url_for('postgres'), { max: 1 });
	try {
		return await fn(sql);
	} finally {
		await sql.end();
	}
}

async function wait_task(id: string | null): Promise<unknown> {
	for (let i = 0; i < 600; i += 1) {
		const task = id ? get_task(id) : null;
		if (task && task.status !== 'running') {
			if (task.status === 'error') throw new Error(task.error ?? 'falló');
			return task.result;
		}
		await Bun.sleep(100);
	}
	throw new Error('el trabajo no terminó');
}

async function derived(): Promise<string[]> {
	return admin(async (sql) => {
		const rows = (await sql.unsafe(`SELECT datname FROM pg_database WHERE starts_with(datname, $1)`, [
			`${db_name()}__`,
		])) as Array<{ datname: string }>;
		return rows.map((r) => r.datname);
	});
}

async function drop_derived(): Promise<void> {
	for (const name of await derived()) {
		await admin((sql) => sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
	}
}

let sql: Bun.SQL;
let root: string;
let uploads: string;

suite('combinar contra Postgres real (#372)', () => {
	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), 'imperium-merge-'));
		uploads = join(root, 'uploads');
		mkdirSync(uploads, { recursive: true });
		process.env.MULTER_UPLOAD_FOLDER = uploads;
		process.env.DATABASE_URL = URL_BASE;
		process.env.DB_ADMIN_RESTART_AFTER_RESTORE = '0';
		reset_tasks();
		reset_db_admin_capabilities();
		await drop_derived();
		await admin(async (a) => {
			await a.unsafe(`DROP DATABASE IF EXISTS "${db_name()}" WITH (FORCE)`);
			await a.unsafe(`CREATE DATABASE "${db_name()}"`);
		});
		sql = new Bun.SQL(URL_BASE);
		await sql.unsafe('CREATE SCHEMA subject_configuracion');
		await sql.unsafe('CREATE TABLE subject_configuracion."user" (id text primary key, email text, password text)');
		await sql.unsafe(`INSERT INTO subject_configuracion."user" VALUES ('u1','admin@prueba','hash-viejo')`);
		await sql.unsafe('CREATE TABLE public.imperium_sessions (id text primary key, payload jsonb)');
		await sql.unsafe(`INSERT INTO public.imperium_sessions VALUES ('s1','{}')`);
		await sql.unsafe('CREATE TABLE prueba (id serial primary key, nota text)');
		await sql.unsafe(`INSERT INTO prueba (id, nota) VALUES (1,'uno'),(2,'dos'),(3,'tres')`);
		await sql.unsafe('CREATE TABLE hijo (id int primary key, prueba_id int NOT NULL REFERENCES prueba(id))');
		await sql.unsafe(`INSERT INTO hijo VALUES (10, 3)`);
		await sql.unsafe('CREATE TABLE sin_llave (x int)');
		await sql.unsafe(`INSERT INTO sin_llave VALUES (1)`);
		writeFileSync(join(uploads, 'foto.jpg'), 'original');
		writeFileSync(join(uploads, 'a.pdf'), 'a');
	});

	afterAll(async () => {
		await sql.end().catch(() => undefined);
		await drop_derived();
		await admin((a) => a.unsafe(`DROP DATABASE IF EXISTS "${db_name()}" WITH (FORCE)`));
		rmSync(root, { recursive: true, force: true });
	});

	let backup_id = '';
	let analysis: MergeAnalysis;

	it('analiza sin tocar la base activa: nuevos, iguales y conflictos por tabla', async () => {
		const manifest = await create_backup(
			sql,
			{ label: 'prueba', include_attachments: true, trigger: 'manual', id: 'prueba-combinar' },
			actor,
			handle,
		);
		backup_id = manifest.id;
		// Después del respaldo: se cambia uno, se borra otro (con su hijo) y se agrega uno nuevo.
		await sql.unsafe(`UPDATE prueba SET nota = 'UNO cambiado' WHERE id = 1`);
		await sql.unsafe(`UPDATE subject_configuracion."user" SET password = 'hash-nuevo'`);
		await sql.unsafe(`DELETE FROM hijo WHERE id = 10`);
		await sql.unsafe(`DELETE FROM prueba WHERE id = 3`);
		await sql.unsafe(`INSERT INTO prueba (id, nota) VALUES (4,'cuatro')`);
		writeFileSync(join(uploads, 'foto.jpg'), 'cambiada');
		unlinkSync(join(uploads, 'a.pdf'));

		const preview = await restore_preview(sql, backup_id);
		expect(preview.blockers).toEqual([]);
		remember_preview(backup_id, preview);

		const task = start_merge_analysis(sql, backup_id);
		analysis = (await wait_task(task.id)) as MergeAnalysis;
		const by = Object.fromEntries(analysis.tables.map((t) => [t.table, t]));
		expect(by['public.prueba']).toMatchObject({ nuevos: 1, iguales: 1, conflictos: 1, omitida: null });
		expect(by['public.hijo']).toMatchObject({ nuevos: 1, conflictos: 0 });
		expect(by['public.sin_llave']!.omitida).toMatch(/llave primaria/);
		expect(by['public.imperium_sessions']!.omitida).toMatch(/Sesiones/);
		const conflict = analysis.conflicts.find((c) => c.table === 'public.prueba')!;
		expect(conflict.key_label).toBe('id = 1');
		expect(conflict.changes).toEqual([{ column: 'nota', existing: 'UNO cambiado', incoming: 'uno' }]);
		const user_conflict = analysis.conflicts.find((c) => c.table === 'subject_configuracion.user')!;
		expect(user_conflict.changes[0]).toEqual({ column: 'password', existing: '(oculto)', incoming: '(oculto)' });
		expect(get_merge_analysis(analysis.id)).not.toBeNull();
		expect((await derived()).some((n) => n === analysis.temp_database)).toBe(true);
		const rows = (await sql.unsafe('SELECT id FROM prueba ORDER BY id')) as Array<{ id: number }>;
		expect(rows.map((r) => r.id)).toEqual([1, 2, 4]);
	});

	it('aplica uno por uno con respaldo de seguridad: agrega, reemplaza lo elegido y no borra nada', async () => {
		await expect(start_merge(sql, analysis.id, { strategy: 'nuevo' }, 'otra', actor)).rejects.toThrow(/nombre de la base/);
		await expect(
			start_merge(sql, analysis.id, { strategy: 'nuevo' }, db_name(), { ...actor, origin: 'app' }),
		).rejects.toThrow(/sesión/);

		const record = await start_merge(
			sql,
			analysis.id,
			{
				strategy: 'uno_por_uno',
				decisions: { [conflict_id('public.prueba', '[1]')]: 'nuevo' },
				merge_attachments: true,
				skip_restart: true,
			},
			db_name(),
			actor,
		);
		expect(record.kind).toBe('combinar');
		await wait_task(record.task_id);
		const done = get_restore(record.id)!;
		expect(done.status).toBe('listo');
		expect(done.safety_backup_id).toMatch(/^seguridad-/);
		expect(find_backup(done.safety_backup_id!)).not.toBeNull();
		expect(restore_gate_state().phase).toBe('libre');
		const result = (done.merge as { result: MergeResult }).result;
		const prueba = result.tables.find((t) => t.table === 'public.prueba')!;
		expect(prueba).toMatchObject({ agregados: 1, reemplazados: 1, conservados: 0, iguales: 1 });
		const user = result.tables.find((t) => t.table === 'subject_configuracion.user')!;
		expect(user.conservados).toBe(1);
		expect(result.attachments_added).toBe(1);

		const rows = (await sql.unsafe('SELECT id, nota FROM prueba ORDER BY id')) as Array<{ id: number; nota: string }>;
		expect(rows).toEqual([
			{ id: 1, nota: 'uno' },
			{ id: 2, nota: 'dos' },
			{ id: 3, nota: 'tres' },
			{ id: 4, nota: 'cuatro' },
		]);
		const hijos = (await sql.unsafe('SELECT id FROM hijo')) as Array<{ id: number }>;
		expect(hijos.map((h) => h.id)).toEqual([10]);
		const [pwd] = (await sql.unsafe('SELECT password FROM subject_configuracion."user"')) as Array<{ password: string }>;
		expect(pwd!.password).toBe('hash-nuevo');
		const [sess] = (await sql.unsafe('SELECT count(*)::int AS n FROM public.imperium_sessions')) as Array<{ n: number }>;
		expect(sess!.n).toBe(1);
		// La secuencia quedó arriba del id más alto copiado.
		const [next] = (await sql.unsafe(`INSERT INTO prueba (nota) VALUES ('cinco') RETURNING id`)) as Array<{ id: number }>;
		expect(next!.id).toBe(5);
		expect(readFileSync(join(uploads, 'foto.jpg'), 'utf8')).toBe('cambiada');
		expect(existsSync(join(uploads, 'a.pdf'))).toBe(true);
		expect(await derived()).not.toContain(analysis.temp_database);
		expect(get_merge_analysis(analysis.id)).toBeNull();
	});
});
