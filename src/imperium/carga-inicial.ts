import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { run_batch_import } from './batch-import.ts';
import { type HojaCarga } from './carga-inicial-plantilla.ts';

export async function importar_carga_inicial(params: {
	store: ImperiumStore;
	hojas: HojaCarga[];
	dry_run?: boolean;
	persist_create: (resource: string, doc: ImperiumDoc) => Promise<ImperiumDoc>;
	persist_update: (resource: string, id: string, doc: ImperiumDoc) => Promise<ImperiumDoc | null>;
}): Promise<{ hojas: Array<{ recurso: string; summary: Record<string, unknown> }> }> {
	const hojas: Array<{ recurso: string; summary: Record<string, unknown> }> = [];
	for (const hoja of params.hojas) {
		const result = (await run_batch_import({
			store: params.store,
			resource: hoja.recurso,
			rows: hoja.filas,
			match_field: null,
			dry_run: params.dry_run,
			persist_create: (doc) => params.persist_create(hoja.recurso, doc),
			persist_update: (id, doc) => params.persist_update(hoja.recurso, id, doc),
		})) as Record<string, unknown>;
		const summary = (result.summary ?? {}) as Record<string, unknown>;
		hojas.push({ recurso: hoja.recurso, summary });
	}
	return { hojas };
}
