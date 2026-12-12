import { describe, expect, test } from 'bun:test';
import { debug_filter_values } from './debug-log-flow.ts';
import { debug_log_filter_values_sql, type ImperiumStore } from './store.ts';

// Datalist de Usuario y Archivo origen en Logs y Estadísticas.
describe('debug-log filter-values', () => {
	test('usuario: nombre, correo o user del request, sin vacíos, con término', () => {
		const params: unknown[] = [];
		const sql = debug_log_filter_values_sql('"t"', 'user', 'ana', params);
		expect(sql).toContain("payload #>> '{request_context,user,name}'");
		expect(sql).toContain("payload #>> '{request_context,user,email}'");
		expect(sql).toContain('IS NOT NULL');
		expect(sql).toContain('ILIKE $1');
		expect(sql).toContain('LIMIT 50');
		expect(params).toEqual(['%ana%']);
	});

	test('archivo origen lee origin.file y sin término no agrega parámetros', () => {
		const params: unknown[] = [];
		const sql = debug_log_filter_values_sql('"t"', 'origin_file', '', params);
		expect(sql).toContain("payload #>> '{origin,file}'");
		expect(sql).not.toContain('ILIKE');
		expect(params).toEqual([]);
	});

	test('la acción devuelve opciones {value,label,count} y rechaza otros campos', async () => {
		const calls: Array<[string, string]> = [];
		const store = {
			debug_log_filter_values: async (field: string, q: string) => {
				calls.push([field, q]);
				return [{ value: 'Ana', count: 3 }];
			},
		} as unknown as ImperiumStore;
		const url = new URL('http://x/api/debug-log/filter-values/user?termino=an');
		const res = await debug_filter_values(store, url, 'user');
		expect(res.data).toEqual([{ value: 'Ana', label: 'Ana', count: 3 }]);
		expect(calls).toEqual([['user', 'an']]);
		await expect(debug_filter_values(store, url, 'message')).rejects.toThrow('no soportado');
	});
});
