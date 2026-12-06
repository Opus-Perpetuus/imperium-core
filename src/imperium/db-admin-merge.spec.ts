/** Piezas puras de «Combinar respaldo con lo que existe» (#372). */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	changed_columns,
	choice_for,
	clean_decisions,
	compare_rows,
	conflict_id,
	insertion_order,
	is_excluded_table,
	key_label,
	move_missing,
	plan_table,
	short_value,
	sum_results,
	valid_strategy,
} from './db-admin-merge.ts';

describe('combinar respaldos (#372)', () => {
	it('separa nuevos, iguales y en conflicto por llave', () => {
		const existing = new Map([
			['[1]', 'a'],
			['[2]', 'b'],
			['[9]', 'z'],
		]);
		const incoming = new Map([
			['[1]', 'a'],
			['[2]', 'B'],
			['[3]', 'c'],
		]);
		expect(compare_rows(existing, incoming)).toEqual({ nuevos: ['[3]'], iguales: 1, conflictos: ['[2]'] });
	});

	it('lo que existe y no viene en el respaldo no aparece en ningún grupo (nunca se borra)', () => {
		const cmp = compare_rows(new Map([['[9]', 'z']]), new Map());
		expect(cmp).toEqual({ nuevos: [], iguales: 0, conflictos: [] });
	});

	it('la elección de un conflicto sigue la estrategia; uno por uno, lo no elegido se queda como existe', () => {
		const id = conflict_id('public.prueba', '[1]');
		expect(choice_for('nuevo', undefined, id)).toBe('nuevo');
		expect(choice_for('existente', { [id]: 'nuevo' }, id)).toBe('existente');
		expect(choice_for('uno_por_uno', { [id]: 'nuevo' }, id)).toBe('nuevo');
		expect(choice_for('uno_por_uno', {}, id)).toBe('existente');
	});

	it('plan por tabla: inserta nuevos, reemplaza los que gana el respaldo y cuenta los conservados', () => {
		const t = 'public.prueba';
		const plan = plan_table(t, ['[3]'], ['[1]', '[2]'], 'uno_por_uno', { [conflict_id(t, '[2]')]: 'nuevo' });
		expect(plan).toEqual({ insert: ['[3]'], replace: ['[2]'], keep: 1 });
		expect(plan_table(t, [], ['[1]'], 'nuevo', {})).toEqual({ insert: [], replace: ['[1]'], keep: 0 });
		expect(plan_table(t, [], ['[1]'], 'existente', {})).toEqual({ insert: [], replace: [], keep: 1 });
	});

	it('decisiones del front: solo ids conocidos y elecciones válidas', () => {
		const known = new Set(['a|[1]', 'a|[2]']);
		expect(clean_decisions({ 'a|[1]': 'nuevo', 'a|[2]': 'borrar', 'x|[1]': 'nuevo' }, known)).toEqual({ 'a|[1]': 'nuevo' });
		expect(clean_decisions(null, known)).toEqual({});
		expect(valid_strategy('uno_por_uno')).toBe('uno_por_uno');
		expect(valid_strategy('todo')).toBeNull();
	});

	it('sesiones y bitácora del gestor nunca se combinan', () => {
		expect(is_excluded_table('public.imperium_sessions')).toMatch(/Sesiones/);
		expect(is_excluded_table('db_admin.audit_log')).toMatch(/Bitácora/);
		expect(is_excluded_table('subject_configuracion.user')).toBeNull();
	});

	it('orden de inserción: primero de quien dependen; los ciclos no traban', () => {
		const order = insertion_order(['b.hijo', 'a.padre', 'c.nieto'], [
			{ from: 'b.hijo', to: 'a.padre' },
			{ from: 'c.nieto', to: 'b.hijo' },
			{ from: 'a.padre', to: 'a.padre' },
		]);
		expect(order).toEqual(['a.padre', 'b.hijo', 'c.nieto']);
		const cyc = insertion_order(['x', 'y'], [
			{ from: 'x', to: 'y' },
			{ from: 'y', to: 'x' },
		]);
		expect(cyc.sort()).toEqual(['x', 'y']);
	});

	it('textos del conflicto: llave legible, valores cortos y secretos ocultos', () => {
		expect(key_label(['id'], '[5]')).toBe('id = 5');
		expect(key_label(['a', 'b'], '["x",2]')).toBe('a = x, b = 2');
		expect(short_value('x'.repeat(100)).length).toBe(78);
		expect(short_value(null)).toBe('(vacío)');
		expect(short_value('argon2$abc', 'password')).toBe('(oculto)');
		expect(changed_columns({ id: 1, nota: 'a', n: null }, { id: 1, nota: 'b' }, ['id', 'nota', 'n'])).toEqual(['nota']);
	});

	it('suma el resumen final por tabla', () => {
		const t = sum_results([
			{ table: 'a', agregados: 1, reemplazados: 2, conservados: 3, iguales: 4, omitidos: 0 },
			{ table: 'b', agregados: 1, reemplazados: 0, conservados: 0, iguales: 1, omitidos: 1 },
		]);
		expect(t).toEqual({ agregados: 2, reemplazados: 2, conservados: 3, iguales: 5, omitidos: 1 });
	});

	it('adjuntos: solo se agregan los que faltan; los actuales no se tocan', () => {
		const root = mkdtempSync(join(tmpdir(), 'merge-att-'));
		try {
			const from = join(root, 'from');
			const to = join(root, 'to');
			mkdirSync(join(from, 'sub'), { recursive: true });
			mkdirSync(to, { recursive: true });
			writeFileSync(join(from, 'foto.jpg'), 'respaldo');
			writeFileSync(join(from, 'sub', 'a.pdf'), 'a');
			writeFileSync(join(to, 'foto.jpg'), 'actual');
			expect(move_missing(from, to)).toBe(1);
			expect(readFileSync(join(to, 'foto.jpg'), 'utf8')).toBe('actual');
			expect(existsSync(join(to, 'sub', 'a.pdf'))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
