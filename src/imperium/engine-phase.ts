/** Estado visible de Meilisearch y Redis. Nunca incluye la llave. */
import { redact_secrets } from './secret-box.ts';

export type EngineFase = 'inactivo' | 'instalando' | 'listo' | 'error';

export type EnginePhase = { fase: EngineFase; motivo: string };

const phases: Record<'meili' | 'redis', EnginePhase> = {
	meili: { fase: 'inactivo', motivo: '' },
	redis: { fase: 'inactivo', motivo: '' },
};

export function engine_phase(which: 'meili' | 'redis'): EnginePhase {
	return { ...phases[which] };
}

export function set_engine_phase(which: 'meili' | 'redis', fase: EngineFase, motivo = ''): void {
	phases[which] = { fase, motivo: redact_secrets(motivo).slice(0, 400) };
}
