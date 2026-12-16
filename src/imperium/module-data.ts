import pedido_report_seeds from "./pedido-report-seeds.json";
import physical_device_report_seeds from "./physical-device-report-seeds.json";
/**
 * Siembras de sistema: lectura de `module.data` de seed-src, «Sembrar opciones
 * por defecto», índices de búsqueda y revisión de menús. Ya no hay acciones
 * por módulo: la tabla `module_management` se retiró (PR #838).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ok, type ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

type ModuleCtx = {
	store: ImperiumStore;
	sql: Bun.SQL;
	params: Record<string, string>;
	body: Record<string, unknown>;
	actor?: ImperiumDoc | null;
};

type SeedRecord = {
	model: string;
	override: boolean;
	doc: Record<string, unknown>;
	refs: Record<string, unknown>;
};

const MANUAL_ACTIONS = {
	CLICK: 'click',
	INPUT: 'input',
	NAVIGATE: 'navigate',
	OBSERVE: 'observe',
};

const MANUAL_PLACEMENTS = {
	AUTO: 'auto',
	TOP: 'top',
	RIGHT: 'right',
	BOTTOM: 'bottom',
	LEFT: 'left',
};

/** `IMPERIUM_BACKEND_SRC` sigue siendo el override de la raíz de semillas. */
function backend_src(): string {
	const from_env = process.env.IMPERIUM_BACKEND_SRC;
	if (from_env && existsSync(from_env)) return from_env;
	const catalog = process.env.CATALOG_PATH;
	if (catalog) {
		const candidate = join(dirname(catalog), 'seed-src');
		if (existsSync(candidate)) return candidate;
	}
	return join(import.meta.dir, '../../../seed-src');
}

function kebab_name(value: string) {
	return value
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/[^a-zA-Z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.toLowerCase();
}

function strip_ts_comments(src: string) {
	return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function read_balanced_args(src: string, open_index: number) {
	let depth = 0;
	let in_str: string | null = null;
	let escape = false;
	for (let i = open_index; i < src.length; i++) {
		const c = src[i]!;
		if (in_str) {
			if (escape) {
				escape = false;
				continue;
			}
			if (c === '\\') {
				escape = true;
				continue;
			}
			if (c === in_str) in_str = null;
			continue;
		}
		if (c === '"' || c === "'" || c === '`') {
			in_str = c;
			continue;
		}
		if (c === '(') depth += 1;
		else if (c === ')') {
			depth -= 1;
			if (depth === 0) return src.slice(open_index + 1, i);
		}
	}
	return '';
}

function split_top_args(args: string) {
	const parts: string[] = [];
	let depth_paren = 0;
	let depth_brace = 0;
	let depth_brack = 0;
	let in_str: string | null = null;
	let escape = false;
	let start = 0;
	for (let i = 0; i < args.length; i++) {
		const c = args[i]!;
		if (in_str) {
			if (escape) {
				escape = false;
				continue;
			}
			if (c === '\\') {
				escape = true;
				continue;
			}
			if (c === in_str) in_str = null;
			continue;
		}
		if (c === '"' || c === "'" || c === '`') {
			in_str = c;
			continue;
		}
		if (c === '(') depth_paren += 1;
		else if (c === ')') depth_paren -= 1;
		else if (c === '{') depth_brace += 1;
		else if (c === '}') depth_brace -= 1;
		else if (c === '[') depth_brack += 1;
		else if (c === ']') depth_brack -= 1;
		else if (
			c === ',' &&
			depth_paren === 0 &&
			depth_brace === 0 &&
			depth_brack === 0
		) {
			parts.push(args.slice(start, i).trim());
			start = i + 1;
		}
	}
	const last = args.slice(start).trim();
	if (last) parts.push(last);
	return parts;
}

function extract_exported_strings(src: string) {
	const map = new Map<string, string>();
	for (const match of src.matchAll(
		/export const ([A-Z0-9_]+)\s*=\s*["']([^"']+)["']/g,
	)) {
		map.set(match[1]!, match[2]!);
	}
	return map;
}

function resolve_import_path(spec: string, from_file: string) {
	const root = backend_src();
	if (spec.startsWith('#components/')) {
		return `${join(root, 'components', spec.slice('#components/'.length))}.ts`;
	}
	if (spec.startsWith('#plugins/')) {
		return `${join(root, 'plugins', spec.slice('#plugins/'.length))}.ts`;
	}
	if (spec.startsWith('#models/')) {
		return `${join(root, 'models', spec.slice('#models/'.length))}.ts`;
	}
	if (spec.startsWith('.')) {
		return `${join(dirname(from_file), spec)}.ts`;
	}
	return '';
}

function collect_seed_strings(file: string, seen = new Set<string>()) {
	const strings = new Map<string, string>();
	if (!existsSync(file) || seen.has(file)) return strings;
	seen.add(file);
	const src = readFileSync(file, 'utf8');
	for (const [key, value] of extract_exported_strings(src)) strings.set(key, value);
	for (const match of src.matchAll(
		/import\s+\{([^}]+)\}\s+from\s+["']([^"']+)["']/g,
	)) {
		const names = match[1]!.split(',').map((part) =>
			part.trim().split(/\s+as\s+/)[0]!.trim(),
		);
		if (!names.some((name) => /^[A-Z0-9_]+$/.test(name))) continue;
		const imported = resolve_import_path(match[2]!, file);
		if (!imported || !existsSync(imported)) continue;
		for (const [key, value] of collect_seed_strings(imported, seen)) {
			if (names.includes(key)) strings.set(key, value);
		}
	}
	return strings;
}

function eval_seed_object(expr: string, strings: Map<string, unknown>) {
	let text = expr.trim().replace(/,\s*$/, '');
	text = text.replace(
		/([A-Za-z0-9_]+)Model\.modelName(?:\s+as\s+string)?/g,
		(_, name: string) => JSON.stringify(name),
	);
	text = text.replace(
		/([A-Za-z0-9_]+)\.modelName(?:\s+as\s+string)?/g,
		(_, name: string) => JSON.stringify(name.replace(/Model$/, '')),
	);
	const bindings: Record<string, unknown> = {
		InteractiveManualStepAction: MANUAL_ACTIONS,
		InteractiveManualStepPlacement: MANUAL_PLACEMENTS,
	};
	for (const [key, value] of strings) bindings[key] = value;
	const keys = Object.keys(bindings);
	const values = Object.values(bindings);
	return new Function(...keys, `"use strict"; return (${text});`)(...values);
}

export function parse_module_data_file(
	file: string,
	extra_bindings?: Map<string, unknown>,
): SeedRecord[] {
	const src = strip_ts_comments(readFileSync(file, 'utf8'));
	const strings: Map<string, unknown> = collect_seed_strings(file);
	for (const [key, value] of extra_bindings ?? []) if (!strings.has(key)) strings.set(key, value);
	const records: SeedRecord[] = [];
	let model = '';
	let override = false;
	let i = 0;
	while (i < src.length) {
		const rest = src.slice(i);
		const add = rest.match(
			/^add_model(?:<[^>]*>)?\(\s*([A-Za-z0-9_]+)\.modelName\s*(?:,\s*(true|false))?/,
		);
		if (add) {
			model = add[1]!.replace(/Model$/, '');
			override = add[2] === 'true';
			i += add[0].length;
			continue;
		}
		if (rest.startsWith('.record(') || rest.startsWith('record(')) {
			const paren = src.indexOf('(', i);
			const args = read_balanced_args(src, paren);
			const parts = split_top_args(args);
			try {
				const doc = eval_seed_object(parts[0] ?? '{}', strings);
				const refs = parts[1] ? eval_seed_object(parts[1], strings) : {};
				if (doc && typeof doc === 'object' && (doc as { _ref?: unknown })._ref) {
					records.push({
						model,
						override,
						doc: doc as Record<string, unknown>,
						refs:
							refs && typeof refs === 'object'
								? (refs as Record<string, unknown>)
								: {},
					});
				}
			} catch {
				// El seed original a veces usa helpers; se omite el registro irresoluble.
			}
			i = paren + args.length + 2;
			continue;
		}
		i += 1;
	}
	return records;
}

function find_data_file_in_root(root: string, candidates: Set<string>): string | null {
	if (!existsSync(root)) return null;
	const entries = readdirSync(root, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const entry_path = join(root, entry.name);
		if (candidates.has(entry.name.toLowerCase())) {
			for (const name of ['module.data.ts', 'module.data.js']) {
				const file = join(entry_path, name);
				if (existsSync(file)) return file;
			}
		}
		const nested = find_data_file_in_root(entry_path, candidates);
		if (nested) return nested;
	}
	return null;
}

function resolve_module_data_file(module_record: ImperiumDoc) {
	const root = backend_src();
	const location = String(module_record.module_location ?? '').trim();
	const module_name = String(module_record.module_name ?? '').trim();
	const parent = String(module_record.parent_module ?? '').trim();
	const explicit = [
		location && module_name
			? join(root, location, parent, module_name, 'module.data.ts')
			: '',
		location && module_name
			? join(root, location, module_name, 'module.data.ts')
			: '',
		String(module_record.path ?? '').endsWith('module.data')
			? join(root, `${String(module_record.path)}.ts`)
			: '',
	];
	for (const file of explicit) {
		if (file && existsSync(file)) return file;
	}
	const candidates = new Set(
		[String(module_record.model_id ?? ''), module_name]
			.filter(Boolean)
			.flatMap((value) => [kebab_name(value), value.toLowerCase()]),
	);
	return (
		find_data_file_in_root(join(root, 'components'), candidates) ??
		find_data_file_in_root(join(root, 'plugins'), candidates)
	);
}

/** La imagen del núcleo no lleva modular/seed-src. Estos reportes siguen siendo instalables. */
export function module_seed_records(module_record: ImperiumDoc): SeedRecord[] {
	const file = resolve_module_data_file(module_record);
	const records = file ? parse_module_data_file(file) : [];
	if (String(module_record.model_id ?? '') !== 'Reports') return records;
	const canonical = [...pedido_report_seeds, ...physical_device_report_seeds];
	const canonical_refs = new Set(canonical.map((seed) => seed.doc._ref));
	return [
		...records.filter((record) => !canonical_refs.has(String(record.doc._ref))),
		...canonical,
	];
}

type DefaultSeedStep = { module: string; run: () => Promise<number> };

/** Corre cada paso aislado: uno que falla queda en `errors` y el resto sigue. */
export async function run_default_seed_steps(steps: DefaultSeedStep[]) {
	let documents_created = 0;
	const errors: { module: string; message: string }[] = [];
	for (const step of steps) {
		try {
			documents_created += await step.run();
		} catch (err) {
			errors.push({
				module: step.module,
				message: err instanceof Error ? err.message : String(err),
			});
		}
	}
	const base = documents_created
		? `Se crearon ${documents_created} documento(s) por defecto.`
		: 'No faltaba ningún documento por defecto.';
	const message = errors.length ? `${base} ${errors.length} módulo(s) con error.` : base;
	return ok([{ modules_reviewed: steps.length, documents_created, errors }], message);
}

/**
 * "Sembrar opciones por defecto" (Apps y Servidor): crea lo que falte sin pisar nada.
 * En v13 eso son los parámetros de configuración, los menús y permisos de las
 * apps instaladas y las guías del manual interactivo —los mismos sembradores
 * idempotentes del arranque—, no los `module.data` del árbol Express. No
 * restablece correo ni contraseña del superadministrador. Si ese usuario no
 * existe, el paso lo reporta y el resto sigue. Sí corrige la carpeta o la
 * ruta de los menús de app.
 */
export async function seed_default_data(ctx: ModuleCtx) {
	const { is_seed_admin } = await import('./group-access.ts');
	if (!is_seed_admin(ctx.actor ?? null)) {
		throw Object.assign(
			new Error('Solo el superadministrador puede sembrar las opciones por defecto.'),
			{ status: 403, code: 'admin_required' },
		);
	}
	const { apply_missing_configuration_seeds } = await import('./configuration-seed-sync.ts');
	const { ensure_installed_subject_menus } = await import('./subject-menu-seed.ts');
	const { disabled_subject_slugs } = await import('./subjects-admin.ts');
	const { ensure_seed_admin_logo } = await import('./superadmin-seed.ts');
	const { seed_interactive_manuals } = await import('./interactive-manual-seed.ts');
	return run_default_seed_steps([
		{
			module: 'Superadministrador',
			run: () => ensure_seed_admin_logo(ctx.store),
		},
		{
			module: 'Configuración',
			run: async () =>
				(await apply_missing_configuration_seeds(ctx.store, ctx.sql)).created.length,
		},
		{
			module: 'Menús de apps',
			run: async () => {
				const disabled = await disabled_subject_slugs(ctx.store, ctx.sql);
				const created = await ensure_installed_subject_menus(
					ctx.store,
					ctx.store.subjects.filter((sub) => !disabled.has(sub.slug)),
					ctx.sql,
					{ repair: true },
				);
				return created.menus.length + created.rights.length;
			},
		},
		{
			module: 'Manuales interactivos',
			run: () => seed_interactive_manuals(ctx.store),
		},
	]);
}

/**
 * #403: chequeo de solo lectura de menús declarados vs base, y por grupo lo
 * que se busca vs lo que sale en el árbol. No escribe nada.
 */
export async function menu_audit(ctx: ModuleCtx) {
	const { is_seed_admin } = await import('./group-access.ts');
	if (!is_seed_admin(ctx.actor ?? null)) {
		throw Object.assign(
			new Error('Solo el superadministrador puede revisar los menús.'),
			{ status: 403, code: 'admin_required' },
		);
	}
	const { audit_menu_visibility, group_menu_access } = await import('./menu-audit.ts');
	const { disabled_subject_slugs } = await import('./subjects-admin.ts');
	const { load_installed_menu_snapshots, overlay_snapshot_menus } = await import(
		'./snapshot-menu-overlay.ts'
	);
	const scan = async (resource: string, include_inactive: boolean) => {
		const out: ImperiumDoc[] = [];
		if (!ctx.store.has(resource)) return out;
		for await (const page of ctx.store.scan(resource, { include_inactive })) out.push(...page);
		return out;
	};
	const rows = await scan('menu-management', true);
	const rights = await scan('access-rights', false);
	const groups = await scan('user-group', false);
	const report = audit_menu_visibility({
		view: {
			subjects: overlay_snapshot_menus(
				ctx.store.subjects,
				await load_installed_menu_snapshots(ctx.sql),
			),
		},
		rows,
		disabled: await disabled_subject_slugs(ctx.store, ctx.sql),
		groups: [
			{ name: 'Superadministrador', access: { has_full_access: true } },
			...groups.map((group) => ({
				name: String(group.name ?? group._ref ?? group._id ?? ''),
				ref: String(group._ref ?? ''),
				access: group_menu_access(group, rights, (model) =>
					ctx.store.is_model_installed(model),
				),
			})),
		],
	});
	const hidden = report.groups.reduce((n, g) => n + g.hidden_in_tree.length, 0);
	return ok(
		[report],
		report.ok
			? 'Todos los menús declarados existen y se ven en el menú.'
			: `Faltan ${report.missing.length}, apagados ${report.inactive.length}, escondidos en el árbol ${hidden}.`,
	);
}

/**
 * Siembra de una instalación nueva. El arranque ya crea lo que falte, pero en
 * una base virgen corre antes de que `install-schemas` cree las tablas y no
 * tiene dónde escribir: esto repite esa pasada con las tablas puestas. Las
 * filas de `subject_installs` van antes: sin ellas las apps base cuentan como
 * desinstaladas y no se siembran sus menús. El administrador no nace aquí: la
 * contraseña la pide `install-schemas`.
 */
export async function seed_new_install(
	store: ImperiumStore,
	sql: Bun.SQL,
): Promise<void> {
	const { installed_technical_ids, seed_missing_install_rows } = await import(
		'./subjects-admin.ts'
	);
	await seed_missing_install_rows(store, sql);
	store.set_installed_subjects(await installed_technical_ids(store, sql));
	await store.ensure_defaults();
}
