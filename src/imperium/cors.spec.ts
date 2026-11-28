import { afterEach, describe, expect, test } from 'bun:test';
import { add_cors } from './cors.ts';

const ORIGINAL = process.env.ORIGIN;

afterEach(() => {
	if (ORIGINAL === undefined) delete process.env.ORIGIN;
	else process.env.ORIGIN = ORIGINAL;
});

function call(origin: string | null, status = 200): Response {
	const headers = new Headers();
	if (origin) headers.set('origin', origin);
	const res = add_cors(new Request('http://core/api/auth', { headers }), Response.json({ ok: true }, { status }));
	expect(res).not.toBeNull();
	return res!;
}

describe('CORS contra ORIGIN', () => {
	test('sin Origin no agrega cabeceras (Electron y mismo origen)', () => {
		process.env.ORIGIN = 'https://tenant.example';
		const res = call(null);
		expect(res.headers.get('access-control-allow-origin')).toBeNull();
		expect(res.headers.get('access-control-allow-credentials')).toBeNull();
		expect(res.status).toBe(200);
	});

	test('el origen publicado se refleja y lleva credenciales', () => {
		process.env.ORIGIN = 'https://tenant.example/';
		const res = call('https://tenant.example');
		expect(res.headers.get('access-control-allow-origin')).toBe('https://tenant.example');
		expect(res.headers.get('access-control-allow-credentials')).toBe('true');
		expect(res.headers.get('vary')).toBe('Origin');
	});

	test('otro origen no recibe Allow-Origin', () => {
		process.env.ORIGIN = 'https://tenant.example';
		const res = call('https://evil.example');
		expect(res.headers.get('access-control-allow-origin')).toBeNull();
		expect(res.headers.get('access-control-allow-credentials')).toBeNull();
		expect(res.status).toBe(200);
	});

	test('ORIGIN vacío o ausente no refleja', () => {
		delete process.env.ORIGIN;
		expect(call('https://tenant.example').headers.get('access-control-allow-origin')).toBeNull();
		process.env.ORIGIN = '   ';
		expect(call('https://localhost').headers.get('access-control-allow-origin')).toBeNull();
	});

	test('ORIGIN=* no abre el origen', () => {
		process.env.ORIGIN = '*';
		expect(call('https://tenant.example').headers.get('access-control-allow-origin')).toBeNull();
	});

	test('acepta varios orígenes separados por coma', () => {
		process.env.ORIGIN = 'https://tenant.example, https://tienda.example';
		expect(call('https://tienda.example').headers.get('access-control-allow-origin')).toBe(
			'https://tienda.example',
		);
	});
});
