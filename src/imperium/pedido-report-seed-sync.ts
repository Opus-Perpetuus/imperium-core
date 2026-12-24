/**
 * Sincroniza al arrancar las dos plantillas oficiales de pedidos
 * (`pedido-report-seeds.json`) con `upsert_override_seed`.
 *
 * Una fila sin `seed_fingerprint` ni `seed_fields` —sembrada antes de estampar
 * la huella— se actualiza solo si su contenido coincide con una huella de
 * `official-seed-fingerprints.json`. Si no coincide, se trata como
 * personalización y no se sobrescribe.
 */
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import pedido_report_seeds from './pedido-report-seeds.json';
import { upsert_override_seed, type OverrideSeedDecision } from './seed-override.ts';

export const PEDIDO_REPORT_RESOURCE = 'reports';
export const PEDIDO_REPORT_MODEL = 'Reports';

export const PEDIDO_REPORT_REFS = [
	'reports-pedido-tablero-0',
	'reports-pedido-surtido-0',
] as const;

type SeedLog = Pick<Console, 'info' | 'warn'>;

type SyncStore = Pick<ImperiumStore, 'has' | 'find_where' | 'insert' | 'update'>;

export function official_pedido_report_docs(): ImperiumDoc[] {
	const by_ref = new Map<string, ImperiumDoc>();
	for (const seed of pedido_report_seeds) {
		if (seed.override !== true) continue;
		by_ref.set(String(seed.doc._ref), { ...seed.doc });
	}
	return PEDIDO_REPORT_REFS.map((ref) => {
		const doc = by_ref.get(ref);
		if (!doc) throw new Error(`Falta la plantilla oficial de pedidos ${ref}`);
		return doc;
	});
}

export async function sync_pedido_report_seeds(
	store: SyncStore,
	options: { log?: SeedLog } = {},
): Promise<OverrideSeedDecision[]> {
	if (!store.has(PEDIDO_REPORT_RESOURCE)) return [];
	const decisions: OverrideSeedDecision[] = [];
	for (const doc of official_pedido_report_docs()) {
		decisions.push(
			await upsert_override_seed(
				store as ImperiumStore,
				PEDIDO_REPORT_RESOURCE,
				PEDIDO_REPORT_MODEL,
				doc,
				{ log: options.log },
			),
		);
	}
	return decisions;
}
