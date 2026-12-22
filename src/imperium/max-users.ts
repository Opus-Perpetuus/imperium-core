import type { ImperiumDoc } from './envelope.ts';

export const MAX_USERS_CODE = 'max_users_alcanzado';

export class MaxUsersError extends Error {
	readonly status = 409;
	readonly code = MAX_USERS_CODE;

	constructor(readonly max_users: number) {
		super(
			`Se alcanzó el límite de ${max_users} ${max_users === 1 ? 'usuario activo' : 'usuarios activos'} del plan. Desactiva un usuario o amplía el plan.`,
		);
		this.name = 'MaxUsersError';
	}
}

export function max_users_limite(env: Record<string, string | undefined> = process.env): number | null {
	const raw = String(env.IMPERIUM_MAX_USERS ?? '').trim();
	if (!/^\d+$/.test(raw)) return null;
	const n = Number(raw);
	return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function cuenta(doc: ImperiumDoc | null | undefined): boolean {
	return Boolean(doc) && doc!.is_active !== false && doc!.counts_toward_max_users !== false;
}

export async function assert_cupo_usuarios(
	resource: string,
	antes: ImperiumDoc | null | undefined,
	despues: ImperiumDoc,
	usuarios_que_cuentan: () => Promise<number>,
	env: Record<string, string | undefined> = process.env,
): Promise<void> {
	if (resource !== 'user' && resource !== 'usuario') return;
	const max = max_users_limite(env);
	if (max == null || !cuenta(despues) || cuenta(antes)) return;
	if ((await usuarios_que_cuentan()) >= max) throw new MaxUsersError(max);
}
