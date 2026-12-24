/**
 * Importación grande de productos en segundo plano.
 *
 * El mismo registro que «Reindexar todo» (#268): la ruta contesta con el id y
 * el trabajo sigue después del plazo HTTP. El resultado (y los errores de cada
 * fila) queda en ese trabajo, no solo en la respuesta que el proxy ya cortó.
 * Vive en memoria a propósito: si el núcleo se reinicia a media carga, el
 * trabajo desaparece en vez de quedarse «en curso».
 */
import { get_task, is_running, list_tasks, start_task, type Task } from './db-admin-tasks.ts';
import type { BatchImportProgress } from './batch-import.ts';
import { fail, ok } from './envelope.ts';

export const PRODUCT_BATCH_TASK_KIND = 'product-batch';

/**
 * Hasta esta cantidad, `PUT /products/batch` responde el resumen en la misma
 * petición. La pantalla manda partes de 500 (~12 s, dentro del plazo). Por
 * encima, una sola petición contesta 202: ~4 300 filas de un solo golpe no
 * caben en el plazo HTTP (30 s + 5 s).
 */
export const PRODUCT_BATCH_SYNC_MAX_ROWS = 500;

export type ProductBatchEstado = 'en_curso' | 'terminado' | 'fallido';

export type ProductBatchJob = {
	id: string;
	kind: 'product_batch';
	estado: ProductBatchEstado;
	resource: 'products';
	iniciado: string;
	terminado: string | null;
	total: number;
	procesados: number;
	created: number;
	updated: number;
	failed: number;
	warnings: number;
	error: string | null;
	/** El mismo cuerpo que la importación síncrona, cuando ya terminó. */
	resultado: Record<string, unknown> | null;
};

type LiveJob = Omit<ProductBatchJob, 'estado' | 'terminado' | 'error'>;

const live_jobs = new Map<string, LiveJob>();
/** Cubre el hueco entre el chequeo y el alta del trabajo (un solo hilo). */
let accepting = false;

export function reset_product_batch_jobs(): void {
	live_jobs.clear();
	accepting = false;
}

export function product_batch_is_large(resource: string, rows: number, dry_run: boolean): boolean {
	return resource === 'products' && !dry_run && rows > PRODUCT_BATCH_SYNC_MAX_ROWS;
}

/** La simulación de un archivo grande también se pasa del plazo; no se recorre. */
export function product_batch_simulation_omitted(resource: string, rows: number, dry_run: boolean): boolean {
	return resource === 'products' && dry_run && rows > PRODUCT_BATCH_SYNC_MAX_ROWS;
}

export function product_batch_simulation_body(): Record<string, unknown> {
	return {
		simulation_omitted: true,
		message:
			'El archivo de productos es grande: la vista previa no recorre cada fila. La carga corre en segundo plano.',
	};
}

export function begin_product_batch(input: {
	total: number;
	run: (on_progress: (progress: BatchImportProgress) => void) => Promise<Record<string, unknown>>;
}): { status: number; body: unknown } {
	if (accepting || is_running(PRODUCT_BATCH_TASK_KIND)) {
		const current = view(latest_product_batch());
		return {
			status: 409,
			body: {
				...ok(
					current ? [current] : [],
					'Ya hay una importación de productos en curso; espera a que termine.',
				),
				error: 'product_batch_en_curso',
			},
		};
	}
	accepting = true;
	const live: LiveJob = {
		id: '',
		kind: 'product_batch',
		resource: 'products',
		iniciado: new Date().toISOString(),
		total: input.total,
		procesados: 0,
		created: 0,
		updated: 0,
		failed: 0,
		warnings: 0,
		resultado: null,
	};
	try {
		const task = start_task(PRODUCT_BATCH_TASK_KIND, `Importar ${input.total} productos`, async () => {
			// Ceder primero: la ruta contesta antes de la primera fila.
			await Promise.resolve();
			const result = await input.run((progress) => {
				live.procesados = progress.procesados;
				live.created = progress.created;
				live.updated = progress.updated;
				live.failed = progress.failed;
				live.warnings = progress.warnings;
			});
			live.resultado = result;
			const summary = result.summary;
			if (summary && typeof summary === 'object') {
				const bag = summary as Record<string, unknown>;
				live.created = count(bag.created, live.created);
				live.updated = count(bag.updated, live.updated);
				live.failed = count(bag.failed, live.failed);
				live.warnings = count(bag.warnings, live.warnings);
				live.procesados = live.total;
			}
			return result;
		});
		live.id = task.id;
		live_jobs.set(task.id, live);
		for (const id of live_jobs.keys()) {
			if (!get_task(id)) live_jobs.delete(id);
		}
		const job = view(task)!;
		return { status: 202, body: ok([job], product_batch_message(job)) };
	} finally {
		accepting = false;
	}
}

export function product_batch_status(id: string): { status: number; body: unknown } {
	const task = id ? get_task(id) : latest_product_batch();
	if (id && (!task || task.kind !== PRODUCT_BATCH_TASK_KIND)) {
		const message = 'Esa importación ya no existe (¿se reinició el núcleo?).';
		return { status: 404, body: fail(message, 404).body };
	}
	const job = task && task.kind === PRODUCT_BATCH_TASK_KIND ? view(task) : null;
	if (!job) return { status: 200, body: ok([], 'No hay importaciones de productos recientes.') };
	return { status: 200, body: ok([job], product_batch_message(job)) };
}

export function product_batch_message(job: ProductBatchJob): string {
	if (job.estado === 'en_curso') {
		return `Importación de productos en curso: ${job.procesados} de ${job.total}.`;
	}
	if (job.estado === 'fallido') {
		return `Importación de productos falló: ${job.error ?? 'error desconocido'}.`;
	}
	return `Importación de productos terminada: ${job.created} nuevos, ${job.updated} actualizados, ${job.failed} con errores.`;
}

function latest_product_batch(): Task | null {
	return list_tasks().find((task) => task.kind === PRODUCT_BATCH_TASK_KIND) ?? null;
}

function view(task: Task | null): ProductBatchJob | null {
	const live = task ? live_jobs.get(task.id) : undefined;
	if (!task || !live || task.kind !== PRODUCT_BATCH_TASK_KIND) return null;
	const estado: ProductBatchEstado =
		task.status === 'running' ? 'en_curso' : task.status === 'success' ? 'terminado' : 'fallido';
	return {
		...live,
		estado,
		terminado: task.finished_at,
		error: task.error,
		resultado: estado === 'en_curso' ? null : live.resultado,
	};
}

function count(value: unknown, fallback: number): number {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}
