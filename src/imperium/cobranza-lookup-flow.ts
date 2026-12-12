/**
 * Adaptador del mostrador. No nombra módulos: el puerto pregunta a quien
 * se registró. La pantalla vieja sigue recibiendo un solo cargo.
 * BASE: revisión de Yael.
 */
import './adeudo-registro.ts';
import { buscar_mostrador, hay_mostrador, sincronizar_cargo } from './adeudo-port.ts';
import { ok, type ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

export {
	build_violation_service_lines,
	pronto_pago_hint,
} from './adeudo-proveedor-infraccion.ts';

function text(value: unknown): string {
	return String(value ?? '').trim();
}

export async function sync_cobranza_sources(
	store: ImperiumStore,
	charge: ImperiumDoc | null,
): Promise<void> {
	await sincronizar_cargo(store, charge);
}

export async function lookup_cobranza(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	reference: string,
) {
	const wanted = text(reference);
	if (!wanted) throw new Error('Debes proporcionar una referencia de búsqueda.');
	const hit = await buscar_mostrador(store, actor, wanted);
	if (!hit?.legado) {
		const abierto = await hay_mostrador(store, actor);
		return ok(
			[],
			abierto
				? 'No se encontró un adeudo con esa referencia.'
				: 'No hay servicios de cobro habilitados para tu usuario.',
			0,
		);
	}
	return ok([hit.legado], hit.mensaje || 'Cargo obtenido correctamente.');
}
