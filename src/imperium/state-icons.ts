import { to_coronium_icon } from './coronium-icons.ts';

/**
 * #323: todo estatus lleva ícono. Si la metadata (núcleo, status-option-control
 * o campo personalizado) no trae uno, se elige uno coherente por el valor y, si
 * no hay coincidencia, por el tipo (success/warning/...). Nunca hueco.
 * Copia en el front: frontend/src/app/utils/state-icon.utils.ts (mismas tablas).
 */
const BY_VALUE: ReadonlyArray<[RegExp, string]> = [
	[/^(borrador|draft|nuevo|new)$/, 'file-earmark-richtext'],
	[/cancel|anulad|rechaz|baja$|^inactiv|archiv|fallecid|falsa_alarma/, 'ban'],
	[/^por_surtir$|^pendiente_surtir/, 'box-seam'],
	[/surtiendo|preparando|picking/, 'truck-flatbed'],
	[/^surtid|empacad/, 'boxes'],
	[/enviad|en_ruta|ruta|transito|despach|salida/, 'truck'],
	[/entregad|recibid|recepcion/, 'archive'],
	[/factur/, 'receipt-cutoff'],
	[/pagad|cobrad|conciliad/, 'cash-stack'],
	[/parcial/, 'circle-half'],
	[/confirm|aprobad|autoriz|aplicad|firmad|hecho|complet|termin|resuel|cerrad|ok$|listo/, 'check-circle'],
	[/pendiente|espera|abiert|open|por_/, 'clock'],
	[/proceso|progreso|in_progress|curso|revision|contad|cargad|asignad/, 'gear-wide-connected'],
	[/bloque|incidencia|error|diferencia|caducad/, 'exclamation-triangle'],
	[/convertid|derivad/, 'share'],
];

const BY_TYPE: Record<string, string> = {
	success: 'check-circle',
	warning: 'clock',
	danger: 'x-circle',
	info: 'info-circle',
	primary: 'record-circle',
	notice: 'bell',
	black: 'dash-circle',
	secondary: 'circle',
	neutral: 'circle',
};

export const DEFAULT_STATE_ICON = 'circle';

function slug(value: unknown): string {
	return String(value ?? '')
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.trim()
		.toLowerCase()
		.replace(/\s+/g, '_');
}

/** Ícono por defecto de un estatus sin ícono configurado. */
export function default_state_icon(value: unknown, type?: unknown): string {
	const key = slug(value);
	if (key) {
		for (const [pattern, icon] of BY_VALUE) if (pattern.test(key)) return icon;
	}
	return BY_TYPE[slug(type)] ?? DEFAULT_STATE_ICON;
}

/** El ícono configurado si lo hay; si no, el de `default_state_icon`. */
export function state_icon_or_default(icon: unknown, value: unknown, type?: unknown): string {
	const configured = typeof icon === 'string' ? icon.trim() : '';
	return to_coronium_icon(configured) || default_state_icon(value, type);
}
