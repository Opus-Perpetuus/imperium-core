import { describe, expect, test } from 'bun:test';
import {
	menu_is_under_root,
	menu_path_is_disabled,
	reshape_subject_menus,
} from './auth.ts';
import {
	filter_menus_for_access,
	keep_reshaped_menus_for_access,
} from './group-access.ts';
import { plan_subject_menus } from './subject-menu-seed.ts';
import { ImperiumStore, load_catalog_path } from './store.ts';

describe('menu_path_is_disabled', () => {
	const disabled = new Set(['/turnos', '/vehicle']);

	test('hides the subject root and nested paths', () => {
		expect(menu_path_is_disabled('/turnos', disabled)).toBe(true);
		expect(menu_path_is_disabled('/turnos/shift', disabled)).toBe(true);
		expect(menu_path_is_disabled('/vehicle/maintenance', disabled)).toBe(
			true,
		);
	});

	test('keeps unrelated menus', () => {
		expect(menu_path_is_disabled('/almacen', disabled)).toBe(false);
		expect(menu_path_is_disabled('/turnos-extra', disabled)).toBe(false);
		expect(menu_path_is_disabled('', disabled)).toBe(false);
	});
});

describe('reshape_subject_menus hierarchy', () => {
	const store = {
		subjects: [
			{
				slug: 'control-municipal',
				name: 'Control municipal',
				path: '/control-municipal',
				menu_ref: 'control-municipal-menu-root',
				technical_id: 'subject-control-municipal',
				image: '',
				modules: [
					{
						resource: 'contrato',
						path: '/contrato',
						menu_ref: 'contrato-menu-management-0',
						name: 'Contratos',
					},
					{
						resource: 'violation',
						path: '/violation',
						menu_ref: 'violation-menu-management-0',
						name: 'Infracciones',
					},
					{
						resource: 'orphan',
						path: '/cobranza',
						menu_ref: 'cobranza-menu-management-root',
						name: 'Cobranza',
					},
				],
			},
		],
	};

	test('walks folder parents up to the subject root', () => {
		const folder = { _id: 'folder-agua', parent_id: 'root-cm' };
		const leaf = { _id: 'leaf-contrato', parent_id: 'folder-agua' };
		const by_id = new Map<string, typeof folder | typeof leaf>([
			['root-cm', { _id: 'root-cm', parent_id: null }],
			['folder-agua', folder],
			['leaf-contrato', leaf],
		]);
		expect(menu_is_under_root(leaf, 'root-cm', by_id)).toBe(true);
		expect(menu_is_under_root(folder, 'root-cm', by_id)).toBe(true);
		expect(menu_is_under_root(leaf, 'other-root', by_id)).toBe(false);
	});

	test('keeps seeded folders as the first level; only orphans attach to root', () => {
		const rows = [
			{
				_id: 'root-cm',
				name: 'Control municipal',
				path: '',
				parent_id: null,
				_ref: 'control-municipal-menu-root',
			},
			{
				_id: 'folder-agua',
				name: 'Agua potable',
				path: '',
				parent_id: 'root-cm',
				_ref: 'agua-menu-root',
				icon: 'fa-tint',
			},
			{
				_id: 'folder-infracciones',
				name: 'Infracciones',
				path: '',
				parent_id: 'root-cm',
				_ref: 'violation-menu-management-root',
				icon: 'fa-receipt',
			},
			{
				_id: 'leaf-contrato',
				name: 'Contratos',
				path: '/contrato',
				parent_id: 'folder-agua',
				_ref: 'contrato-menu-management-0',
				icon: 'fa-file-contract',
			},
			{
				_id: 'leaf-violation',
				name: 'Infracciones',
				path: '/violation',
				parent_id: 'folder-infracciones',
				_ref: 'violation-menu-management-0',
				icon: 'fa-file-signature',
			},
			{
				_id: 'leaf-orphan',
				name: 'Cobranza',
				path: '/cobranza',
				parent_id: '',
				_ref: 'cobranza-menu-management-root',
				icon: 'fa-cash-register',
			},
		];
		const out = reshape_subject_menus(store, rows);
		const by_id = Object.fromEntries(out.map((m) => [String(m._id), m]));
		expect(by_id['leaf-contrato']?.parent_id).toBe('folder-agua');
		expect(by_id['leaf-violation']?.parent_id).toBe('folder-infracciones');
		expect(by_id['leaf-orphan']?.parent_id).toBe('root-cm');
		expect(by_id['folder-agua']?.parent_id).toBe('root-cm');
		const first_level = out.filter(
			(m) => String(m.parent_id ?? '') === 'root-cm',
		);
		expect(first_level.map((m) => String(m.name)).sort()).toEqual([
			'Agua potable',
			'Cobranza',
			'Infracciones',
		]);
	});
});

describe('reshape_subject_menus tienda icons', () => {
	const store = {
		subjects: [
			{
				slug: 'tienda',
				name: 'Tienda',
				path: '/tienda',
				menu_ref: 'tienda-menu-root',
				technical_id: 'subject-tienda',
				image: '',
				modules: [
					{
						resource: 'providers',
						path: '/providers',
						menu_ref: 'tienda-providers',
						name: 'Proveedores',
						icon: 'fa-truck',
					},
					{
						resource: 'catalog',
						path: '/catalog',
						menu_ref: 'tienda-catalog',
						name: 'Catálogo',
						icon: 'fa-boxes-stacked',
					},
					{
						resource: 'pricing',
						path: '/pricing',
						menu_ref: 'tienda-pricing',
						name: 'Precios',
						icon: 'fa-coins',
					},
					{
						resource: 'sync',
						path: '/sync',
						menu_ref: 'tienda-sync',
						name: 'Sincronización',
						icon: 'fa-rotate',
					},
					{
						resource: 'orders',
						path: '/orders',
						menu_ref: 'tienda-orders',
						name: 'Pedidos',
						icon: 'fa-clipboard-list',
					},
				],
				menus: [
					{
						name: 'Administración',
						menu_ref: 'tienda-nav-admin',
						path: '',
						icon: 'fa-cogs',
						parent_ref: 'tienda-menu-root',
					},
					{
						name: 'Tienda pública',
						menu_ref: 'tienda-nav-store',
						path: '',
						icon: 'fa-store',
						parent_ref: 'tienda-menu-root',
					},
					{
						name: 'Proveedores',
						menu_ref: 'tienda-providers',
						path: '/providers',
						icon: 'fa-truck',
						parent_ref: 'tienda-nav-admin',
					},
					{
						name: 'Conectores',
						menu_ref: 'tienda-connectors',
						path: '/connectors',
						icon: 'fa-plug',
						parent_ref: 'tienda-nav-admin',
					},
					{
						name: 'Catálogo',
						menu_ref: 'tienda-catalog',
						path: '/catalog',
						icon: 'fa-boxes-stacked',
						parent_ref: 'tienda-nav-admin',
					},
					{
						name: 'Precios',
						menu_ref: 'tienda-pricing',
						path: '/pricing',
						icon: 'fa-coins',
						parent_ref: 'tienda-nav-admin',
					},
					{
						name: 'Sincronización',
						menu_ref: 'tienda-sync',
						path: '/sync',
						icon: 'fa-rotate',
						parent_ref: 'tienda-nav-admin',
					},
					{
						name: 'Pedidos',
						menu_ref: 'tienda-orders',
						path: '/orders',
						icon: 'fa-clipboard-list',
						parent_ref: 'tienda-nav-admin',
					},
					{
						name: 'Inicio',
						menu_ref: 'tienda-store-home',
						path: '/store-home',
						icon: 'fa-house',
						parent_ref: 'tienda-nav-store',
					},
					{
						name: 'Catálogo público',
						menu_ref: 'tienda-store-catalog',
						path: '/store-catalog',
						icon: 'fa-shop',
						parent_ref: 'tienda-nav-store',
					},
					{
						name: 'Carrito',
						menu_ref: 'tienda-store-cart',
						path: '/store-cart',
						icon: 'fa-cart-shopping',
						parent_ref: 'tienda-nav-store',
					},
					{
						name: 'Listas',
						menu_ref: 'tienda-store-lists',
						path: '/store-lists',
						icon: 'fa-list',
						parent_ref: 'tienda-nav-store',
					},
					{
						name: 'Favoritos',
						menu_ref: 'tienda-store-favorites',
						path: '/store-favorites',
						icon: 'fa-heart',
						parent_ref: 'tienda-nav-store',
					},
					{
						name: 'Mis pedidos',
						menu_ref: 'tienda-store-orders',
						path: '/store-orders',
						icon: 'fa-bag-shopping',
						parent_ref: 'tienda-nav-store',
					},
					{
						name: 'Direcciones',
						menu_ref: 'tienda-store-addresses',
						path: '/store-addresses',
						icon: 'fa-location-dot',
						parent_ref: 'tienda-nav-store',
					},
					{
						name: 'Formas de pago',
						menu_ref: 'tienda-store-payment-methods',
						path: '/store-payment-methods',
						icon: 'fa-credit-card',
						parent_ref: 'tienda-nav-store',
					},
				],
			},
		],
	};

	test('a declared copy of the subject root does not parent the root to itself', () => {
		const maquila = {
			subjects: [
				{
					slug: 'maquila',
					name: 'Maquila',
					path: '/maquila-solicitud',
					menu_ref: 'maquila-root',
					technical_id: 'subject-maquila',
					image: '',
					modules: [
						{
							resource: 'maquila-solicitud',
							path: '/maquila-solicitud',
							menu_ref: 'maquila-solicitud-menu-0',
							name: 'Solicitudes de maquila',
						},
					],
					menus: [
						{
							name: 'Maquila',
							menu_ref: 'maquila-root',
							icon: 'buildings',
						},
						{
							name: 'Solicitudes de maquila',
							menu_ref: 'maquila-solicitud-menu-0',
							path: '/maquila-solicitud',
							icon: 'file-earmark-text',
							parent_ref: 'maquila-root',
						},
						{
							name: 'Abonos de maquila',
							menu_ref: 'maquila-abono-menu-0',
							path: '/maquila-abono',
							icon: 'buildings',
							parent_ref: 'maquila-root',
						},
					],
				},
			],
		};
		const out = reshape_subject_menus(maquila, [
			{
				_id: 'root-maq',
				_ref: 'maquila-root',
				name: 'Maquila',
				path: '/maquila-solicitud',
				parent_id: 'root-maq',
				icon: 'buildings',
			},
			{
				_id: 'abono',
				_ref: 'maquila-abono-menu-0',
				name: 'Abonos',
				path: '/maquila-abono',
				parent_id: 'root-maq',
			},
		]);
		const root = out.find((m) => m._ref === 'maquila-root');
		expect(root?.parent_id ?? null).toBeNull();
		expect(root?.icon).toBe('subject:maquila');
		const abono = out.find((m) => m._ref === 'maquila-abono-menu-0');
		const solicitudes = out.find((m) => m._ref === 'maquila-solicitud-menu-0');
		expect(String(abono?.parent_id)).toBe(String(root?._id));
		expect(String(solicitudes?.parent_id)).toBe(String(root?._id));
		expect(solicitudes?.path).toBe('/maquila-solicitud');
	});

	test('root is subject:tienda and every child has a distinct paintable icon', () => {
		const out = reshape_subject_menus(store, []);
		const by_ref = Object.fromEntries(
			out.map((m) => [String(m._ref), m]),
		);
		const root = by_ref['tienda-menu-root'];
		expect(root?.icon).toBe('subject:tienda');
		const admin = by_ref['tienda-nav-admin'];
		const storefront = by_ref['tienda-nav-store'];
		expect(String(admin?.parent_id)).toBe(String(root?._id));
		expect(String(storefront?.parent_id)).toBe(String(root?._id));
		const first_level = out.filter(
			(m) => String(m.parent_id ?? '') === String(root?._id),
		);
		expect(first_level.map((m) => String(m.name)).sort()).toEqual([
			'Administración',
			'Tienda pública',
		]);
		const children = out.filter(
			(m) => String(m._id) !== String(root?._id),
		);
		expect(children.length).toBeGreaterThanOrEqual(16);
		const icons = children.map((m) => String(m.icon ?? '').trim());
		for (const icon of icons) {
			expect(icon).not.toBe('');
			expect(icon).not.toBe('fa-circle');
			expect(icon).not.toBe('package');
			expect(icon).not.toBe('home');
		}
		expect(new Set(icons).size).toBe(icons.length);
		expect(icons.some((icon) => icon === 'package')).toBe(false);
		expect(by_ref['tienda-providers']?.icon).toBe('fa-truck');
		expect(by_ref['tienda-store-cart']?.icon).toBe('fa-cart-shopping');
		expect(String(by_ref['tienda-providers']?.parent_id)).toBe(
			String(admin?._id),
		);
		expect(String(by_ref['tienda-store-home']?.parent_id)).toBe(
			String(storefront?._id),
		);
	});

	test('catalog.json tienda tree is the same contract', async () => {
		const { readFileSync } = await import('node:fs');
		const { join } = await import('node:path');
		const catalog = JSON.parse(
			readFileSync(join(import.meta.dir, '../../catalog.json'), 'utf8'),
		) as {
			subjects: Array<{
				slug: string;
				name: string;
				path: string;
				menu_ref: string;
				technical_id: string;
				image?: string;
				modules: Array<{
					resource: string;
					path: string;
					menu_ref: string;
					name: string;
					icon?: string;
				}>;
				menus?: Array<{
					menu_ref: string;
					name: string;
					path?: string;
					icon: string;
					parent_ref?: string;
				}>;
			}>;
		};
		const tienda = catalog.subjects.find((s) => s.slug === 'tienda');
		expect(tienda).toBeTruthy();
		const out = reshape_subject_menus(
			{
				subjects: [
					{
						slug: tienda!.slug,
						name: tienda!.name,
						path: tienda!.path,
						menu_ref: tienda!.menu_ref,
						technical_id: tienda!.technical_id,
						image: tienda!.image ?? '',
						modules: tienda!.modules.map((m) => ({
							resource: m.resource,
							path: m.path,
							menu_ref: m.menu_ref,
							name: m.name,
							icon: m.icon,
						})),
						menus: tienda!.menus,
					},
				],
			},
			[],
		);
		const root = out.find((m) => String(m._ref) === 'tienda-menu-root');
		expect(root?.icon).toBe('subject:tienda');
		const children = out.filter(
			(m) => String(m._id) !== String(root?._id),
		);
		const names = new Set(children.map((m) => String(m.name)));
		for (const name of [
			'Administración',
			'Tienda pública',
			'Proveedores',
			'Conectores',
			'Catálogo',
			'Precios',
			'Sincronización',
			'Pedidos',
			'Inicio',
			'Catálogo público',
			'Carrito',
			'Listas',
			'Favoritos',
			'Mis pedidos',
			'Direcciones',
			'Formas de pago',
		]) {
			expect(names.has(name)).toBe(true);
		}
		const icons = children.map((m) => String(m.icon ?? '').trim());
		expect(icons.every((icon) => icon && icon !== 'fa-circle')).toBe(true);
		expect(new Set(icons).size).toBe(icons.length);
	});
});

describe('launcher menus respect access after catalog reshape', () => {
	const store = {
		subjects: [
			{
				slug: 'configuraciones-de-vista',
				name: 'Configuraciones de vista',
				path: '/view-config-preset',
				menu_ref: 'view-config-preset-menu-management-0',
				technical_id: 'subject-configuraciones-de-vista',
				image: '',
				modules: [
					{
						resource: 'view-config-preset',
						path: '/view-config-preset',
						menu_ref: 'view-config-preset-menu-management-0',
						name: 'Configuraciones de vista',
					},
				],
			},
			{
				slug: 'control-municipal',
				name: 'Control municipal',
				path: '/control-municipal',
				menu_ref: 'control-municipal-menu-root',
				technical_id: 'subject-control-municipal',
				image: '',
				modules: [
					{
						resource: 'contrato',
						path: '/contrato',
						menu_ref: 'contrato-menu-management-0',
						name: 'Contratos',
					},
				],
			},
		],
	};

	function launcher_menus(
		rows: Array<Record<string, unknown>>,
		access: {
			has_user_groups?: boolean;
			menu_ids?: string[];
			models?: string[];
			has_full_access?: boolean;
		},
	) {
		const filtered = filter_menus_for_access(rows, access);
		return keep_reshaped_menus_for_access(
			filtered,
			reshape_subject_menus(store, filtered),
		);
	}

	test('reshape solo no oculta Configuraciones de vista; el recorte ACL sí', () => {
		const leaked = reshape_subject_menus(store, []);
		expect(
			leaked.some(
				(m) => String(m._ref) === 'view-config-preset-menu-management-0',
			),
		).toBe(true);
		expect(launcher_menus([], { has_user_groups: true, menu_ids: [] })).toEqual(
			[],
		);
	});

	test('COORDINACIONES sin ViewConfigPreset no ve esa app', () => {
		const rows = [
			{
				_id: 'vista-1',
				name: 'Configuraciones de vista',
				path: '/view-config-preset',
				parent_id: null,
				_ref: 'view-config-preset-menu-management-0',
				model: 'ViewConfigPreset',
			},
			{
				_id: 'leaf-contrato',
				name: 'Contratos',
				path: '/contrato',
				parent_id: null,
				_ref: 'contrato-menu-management-0',
				model: 'Contrato',
			},
		];
		const out = launcher_menus(rows, {
			has_user_groups: true,
			menu_ids: ['vista-1', 'leaf-contrato'],
			models: ['Contrato'],
		});
		const refs = out.map((m) => String(m._ref ?? ''));
		expect(refs).toContain('contrato-menu-management-0');
		expect(refs).not.toContain('view-config-preset-menu-management-0');
		expect(
			out.some((m) =>
				String(m.path ?? '').includes('/view-config-preset'),
			),
		).toBe(false);
		expect(
			out.some(
				(m) => String(m.subject_slug ?? '') === 'configuraciones-de-vista',
			),
		).toBe(false);
	});
});

describe('lanzador de almacén', () => {
	const store = new ImperiumStore(
		null as unknown as Bun.SQL,
		load_catalog_path(),
	);
	const root = {
		_id: 'root',
		_ref: 'menu-management-inventory',
		name: 'Almacén',
		path: '',
		parent_id: null,
		icon: 'fa-warehouse',
	};

	test('la tarjeta de entradas de costo no repite el nombre de movimientos', () => {
		const out = reshape_subject_menus(store, [
			root,
			{
				_id: 'cost',
				_ref: 'inventory-cost-entry-menu-management-0',
				name: 'Movimientos de inventario',
				path: '/inventory-cost-entry',
				parent_id: 'root',
				icon: 'fa-boxes-stacked',
			},
			{
				_id: 'mov',
				_ref: 'inventory-movement-menu-management-0',
				name: 'Movimientos de inventario',
				path: '/inventory-movement',
				parent_id: 'root',
				icon: 'fa-right-left',
			},
		]);
		const by_ref = new Map(out.map((m) => [String(m._ref ?? ''), m]));
		expect(by_ref.get('inventory-cost-entry-menu-management-0')?.name).toBe(
			'Entradas de costo',
		);
		expect(by_ref.get('inventory-movement-menu-management-0')?.name).toBe(
			'Movimientos de inventario',
		);
	});

	test('seriales muestra el nombre del catálogo aunque el menú guardado esté en inglés', () => {
		const store = new ImperiumStore(
			null as unknown as Bun.SQL,
			load_catalog_path(),
		);
		const out = reshape_subject_menus(store, [
			{
				_id: 'root-conf',
				_ref: 'module-management-menu-root-settings',
				name: 'Configuración',
				path: '/configuracion',
				parent_id: null,
			},
			{
				_id: 'counters',
				_ref: 'auto-increment-control-menu-management-0',
				name: 'Configuración de counters',
				path: '/auto-increment-control',
				parent_id: 'root-conf',
			},
			{
				_id: 'pattern',
				_ref: 'custom-pattern-condition-menu-management-0',
				name: 'Custom pattern',
				path: '/custom-pattern-condition',
				parent_id: 'root-conf',
			},
		]);
		const by_ref = new Map(out.map((m) => [String(m._ref ?? ''), m]));
		expect(by_ref.get('auto-increment-control-menu-management-0')?.name).toBe(
			'Configuración de contadores',
		);
		expect(by_ref.get('custom-pattern-condition-menu-management-0')?.name).toBe(
			'Patrón personalizado',
		);
	});

	test('un almacén ya instalado muestra Traslados aunque esa fila no esté guardada', () => {
		const almacen = store.subjects.find((sub) => sub.slug === 'almacen');
		expect(almacen?.menus?.some((menu) => menu.menu_ref === 'inventory-movement-traslado-menu-0')).toBe(
			true,
		);
		const out = reshape_subject_menus(store, [
			root,
			{
				_id: 'mov',
				_ref: 'inventory-movement-menu-management-0',
				name: 'Movimientos de inventario',
				path: '/inventory-movement',
				parent_id: 'root',
			},
		]);
		const traslado = out.find((menu) => menu._ref === 'inventory-movement-traslado-menu-0');
		expect(traslado?.name).toBe('Traslados');
		expect(traslado?.path).toBe('/inventory-movement/traslado');
		expect(String(traslado?.parent_id)).toBe('root');
		const planned = plan_subject_menus(almacen!, [
			{ _ref: 'menu-management-inventory' },
			...almacen!.modules.map((mod) => ({ _ref: mod.menu_ref })),
			// Surtido/Por surtir ya están guardados en un almacén instalado.
			...(almacen!.menus ?? [])
				.filter((menu) => menu.menu_ref !== 'inventory-movement-traslado-menu-0')
				.map((menu) => ({ _ref: menu.menu_ref })),
		]);
		expect(planned.map((row) => row._ref)).toEqual(['inventory-movement-traslado-menu-0']);
		expect(planned[0]).toMatchObject({
			name: 'Traslados',
			path: '/inventory-movement/traslado',
			parent_ref: 'menu-management-inventory',
		});
	});

	test('lotes y series no usa el círculo vacío', () => {
		const out = reshape_subject_menus(store, [
			root,
			{
				_id: 'lot',
				_ref: 'inventory-lot-menu-management-0',
				name: 'Lotes y series',
				path: '/inventory-lot',
				parent_id: 'root',
				icon: 'fa-circle',
			},
		]);
		const lot = out.find((m) => m._ref === 'inventory-lot-menu-management-0');
		expect(String(lot?.icon ?? '')).toBe('fa-barcode');
	});
});

describe('control de emergencias: submenú Categorías', () => {
	const store = new ImperiumStore(
		null as unknown as Bun.SQL,
		load_catalog_path(),
	);
	const ce = store.subjects.find((sub) => sub.slug === 'control-emergencias');
	const FOLDER = 'control-emergencias-nav-categorias';
	const CATEGORIAS = [
		['categoria-despensa-solidaria-menu-management-0', '/categoria-despensa-solidaria', 110],
		['categoria-inventario-sanitario-menu-management-0', '/categoria-inventario-sanitario', 120],
		['categoria-directorio-contactos-menu-management-0', '/categoria-directorio-contactos', 130],
		['categoria-base-volcanica-menu-management-0', '/categoria-base-volcanica', 150],
	] as const;
	// Como están hoy en SEREM: las cuatro, sueltas bajo la raíz de la app.
	const root = {
		_id: 'ce-root',
		_ref: 'control-emergencias-menu-root',
		name: 'Control de emergencias',
		path: '/control-emergencias',
		parent_id: null,
	};
	const flat_rows = () => [
		root,
		{
			_id: 'dir',
			_ref: 'directorio-contactos-menu-management-0',
			name: 'Directorio de contactos',
			path: '/directorio-contactos',
			parent_id: 'ce-root',
			order: 50,
			model: 'DirectorioContactos',
		},
		...CATEGORIAS.map(([ref, path, order]) => ({
			_id: `id-${ref}`,
			_ref: ref,
			name: ref,
			path,
			parent_id: 'ce-root',
			order,
			model: '',
		})),
	];

	test('el catálogo declara la carpeta y sus cuatro hijas', () => {
		const menus = ce?.menus ?? [];
		const folder = menus.find((m) => m.menu_ref === FOLDER);
		expect(folder).toMatchObject({
			name: 'Categorías',
			path: '',
			parent_ref: 'control-emergencias-menu-root',
		});
		const kids = menus.filter((m) => m.parent_ref === FOLDER);
		expect(kids.map((m) => m.menu_ref).sort()).toEqual(
			CATEGORIAS.map(([ref]) => ref).sort(),
		);
	});

	test('un servidor ya instalado ve las cuatro dentro de Categorías', () => {
		const out = reshape_subject_menus(store, flat_rows());
		const folder = out.find((m) => m._ref === FOLDER);
		expect(folder?.name).toBe('Categorías');
		expect(String(folder?.parent_id)).toBe('ce-root');
		for (const [ref, path] of CATEGORIAS) {
			const row = out.find((m) => m._ref === ref);
			expect(row?.path).toBe(path);
			expect(String(row?.parent_id)).toBe(String(folder?._id));
		}
		const directorio = out.find(
			(m) => m._ref === 'directorio-contactos-menu-management-0',
		);
		expect(String(directorio?.parent_id)).toBe('ce-root');
	});

	test('con la carpeta ya guardada se usa esa fila', () => {
		const rows = [
			...flat_rows(),
			{
				_id: 'folder-db',
				_ref: FOLDER,
				name: 'Categorías',
				path: '',
				parent_id: 'ce-root',
				order: 160,
				model: '',
			},
		];
		const out = reshape_subject_menus(store, rows);
		expect(out.filter((m) => m._ref === FOLDER)).toHaveLength(1);
		for (const [ref] of CATEGORIAS) {
			const row = out.find((m) => m._ref === ref);
			expect(String(row?.parent_id)).toBe('folder-db');
		}
	});

	test('el arranque solo inserta la carpeta; no toca las categorías guardadas', () => {
		const existing = [
			{ _ref: 'control-emergencias-menu-root' },
			...ce!.modules.map((mod) => ({ _ref: mod.menu_ref })),
		];
		const planned = plan_subject_menus(ce!, existing);
		expect(planned.map((row) => row._ref)).toEqual([FOLDER]);
		expect(planned[0]).toMatchObject({
			name: 'Categorías',
			path: '',
			parent_ref: 'control-emergencias-menu-root',
			model: '',
		});
	});

	test('un grupo con una sola categoría ve la carpeta que la contiene', () => {
		const rows = flat_rows();
		const ref = CATEGORIAS[3][0];
		const filtered = filter_menus_for_access(rows, {
			has_user_groups: true,
			menu_ids: [`id-${ref}`],
			models: [],
		});
		const out = keep_reshaped_menus_for_access(
			filtered,
			reshape_subject_menus(store, filtered),
		);
		const refs = out.map((m) => String(m._ref ?? ''));
		expect(refs).toContain(ref);
		expect(refs).toContain(FOLDER);
		expect(refs).toContain('control-emergencias-menu-root');
		expect(refs).not.toContain(CATEGORIAS[0][0]);
	});
});

describe('reshape_subject_menus vehiculos icons', () => {
	const GENERIC = new Set(['', 'fa-circle', 'fa-cube', 'fa-folder', 'package', 'home']);
	const store = new ImperiumStore(null as unknown as Bun.SQL, load_catalog_path());
	const vehiculos = store.subjects.find((sub) => sub.slug === 'vehiculos');

	test('cada submenú distinto de /vehicle declara un icono propio', () => {
		const children = (vehiculos?.modules ?? []).filter(
			(mod) => String(mod.path ?? '').replace(/\/+$/, '') !== '/vehicle',
		);
		expect(children.map((mod) => mod.menu_ref).sort()).toEqual(
			[
				'bitacora-menu',
				'carga-combustible-menu',
				'documento-vehiculo-menu',
				'envio-revision-menu',
				'falla-menu',
				'lectura-uso-menu',
				'mantenimiento-correctivo-menu',
				'mantenimiento-preventivo-menu',
				'plantilla-revision-menu',
				'servicio-programado-menu',
				'vehiculos-padron-menu',
			].sort(),
		);
		const icons = children.map((mod) => String(mod.icon ?? '').trim());
		for (const icon of icons) {
			expect(GENERIC.has(icon)).toBe(false);
		}
		expect(new Set(icons).size).toBe(icons.length);

		const fresh = reshape_subject_menus(store, []);
		for (const mod of children) {
			const row = fresh.find((menu) => menu._ref === mod.menu_ref);
			expect(String(row?.icon ?? '')).toBe(mod.icon);
			expect(String(row?.path ?? '')).toBe(mod.path);
		}

		const stale = reshape_subject_menus(
			store,
			children.map((mod) => ({
				_id: `id-${mod.menu_ref}`,
				_ref: mod.menu_ref,
				name: mod.name,
				path: mod.path,
				parent_id: 'vehiculos-root',
				icon: 'fa-circle',
			})),
		);
		for (const mod of children) {
			const row = stale.find((menu) => menu._ref === mod.menu_ref);
			expect(String(row?.icon ?? '')).toBe(mod.icon);
		}
	});

	test('el registro de vehículos es un hijo del panel y plan_subject_menus no se lo salta', () => {
		const folder = vehiculos?.menu_ref;
		expect(folder).toBe('vehicle-menu-management-0');
		expect(vehiculos?.path).toBe('/vehicle');
		const padron = vehiculos?.modules.find(
			(mod) => mod.menu_ref === 'vehiculos-padron-menu',
		);
		expect(padron).toMatchObject({
			name: 'Registro de vehículos',
			path: '/padron-vehiculos',
			icon: 'fa-bus',
		});
		expect(padron?.menu_ref).not.toBe(folder);

		const con_carpeta = plan_subject_menus(vehiculos!, [{ _ref: folder! }]);
		expect(con_carpeta.map((row) => row._ref)).toContain('vehiculos-padron-menu');
		expect(con_carpeta.map((row) => row._ref)).toContain('falla-menu');
		expect(
			con_carpeta.find((row) => row._ref === 'vehiculos-padron-menu'),
		).toMatchObject({
			name: 'Registro de vehículos',
			path: '/padron-vehiculos',
			icon: 'fa-bus',
			parent_ref: 'vehicle-menu-management-0',
		});
		expect(
			con_carpeta.find((row) => row._ref === 'vehiculos-recordatorios-menu'),
		).toMatchObject({
			name: 'Recordatorios',
			path: '/recordatorios',
			icon: 'fa-bell',
			parent_ref: 'vehicle-menu-management-0',
		});

		const fresco = plan_subject_menus(vehiculos!, []);
		expect(fresco.map((row) => row._ref)).toContain('vehicle-menu-management-0');
		expect(fresco.map((row) => row._ref)).toContain('vehiculos-padron-menu');
		expect(fresco.filter((row) => row._ref === 'vehiculos-padron-menu')).toHaveLength(1);

		const panel = reshape_subject_menus(store, [
			{
				_id: 'folder-id',
				_ref: folder,
				name: 'Vehículos',
				path: '/vehicle',
				parent_id: null,
			},
		]);
		expect(
			panel.find((row) => row._ref === 'vehiculos-padron-menu'),
		).toMatchObject({
			name: 'Registro de vehículos',
			path: '/padron-vehiculos',
			parent_id: 'folder-id',
		});
	});
});

describe('reshape_subject_menus: path compartido con app sin instalar', () => {
	test('Pedidos de Ventas sigue visible si logística no está instalada', () => {
		const store = {
			subjects: [
				{ slug: 'ventas', name: 'Ventas', path: '/ventas', menu_ref: 'pedidos_menu_root', technical_id: 'subject-ventas', image: '',
					modules: [{ resource: 'pedidos', path: '/pedidos', menu_ref: 'pedidos-ventas-menu-0', name: 'Pedidos' }] },
				{ slug: 'logistica', name: 'Logística', path: '/logistica', menu_ref: 'logistica-root', technical_id: 'subject-logistica', image: '',
					modules: [{ resource: 'pedidos', path: '/pedidos', menu_ref: 'logistics-pedidos-empaque-menu-0', name: 'Pedidos por empacar' }] },
			],
		} as unknown as Pick<ImperiumStore, 'subjects'>;
		const rows = [
			{ _id: 'root', name: 'Ventas', path: '', parent_id: null, _ref: 'pedidos_menu_root', is_active: true },
			{ _id: 'ped', name: 'Pedidos', path: '/pedidos', parent_id: 'root', _ref: 'pedidos-ventas-menu-0', is_active: true },
		];
		const out = reshape_subject_menus(store, rows, new Set(['logistica']));
		expect(out.some((m) => m.path === '/pedidos' && m.parent_id === 'root')).toBe(true);
	});
});

describe('reshape_subject_menus: /pedidos en Almacén, Logística y Ventas (ticket 405)', () => {
	const store = new ImperiumStore(
		null as unknown as Bun.SQL,
		load_catalog_path(),
	);
	const installed = ['almacen', 'logistica', 'ventas'];
	const disabled = new Set(
		store.subjects.map((sub) => sub.slug).filter((slug) => !installed.includes(slug)),
	);
	const seeded_rows = () =>
		store.subjects
			.filter((sub) => installed.includes(sub.slug))
			.flatMap((sub) => plan_subject_menus(sub, []))
			.map((plan) => ({
				_id: `id-${plan._ref}`,
				_ref: plan._ref,
				name: plan.name,
				path: plan.path,
				parent_id: plan.parent_ref ? `id-${plan.parent_ref}` : null,
				order: plan.order,
				model: plan.model,
				is_active: true,
			}));
	const trail = (menus: Array<Record<string, unknown>>, ref: string) => {
		const by_id = new Map(menus.map((m) => [String(m._id), m]));
		let cursor = menus.find((m) => m._ref === ref);
		const names: string[] = [];
		while (cursor) {
			names.unshift(String(cursor.name));
			cursor = cursor.parent_id ? by_id.get(String(cursor.parent_id)) : undefined;
		}
		return names.join(' > ');
	};

	test('admin con filas sembradas: cada app conserva su menú de /pedidos', () => {
		const out = reshape_subject_menus(store, seeded_rows(), disabled, true);
		expect(trail(out, 'logistics-pedidos-empaque-menu-0')).toBe('Logística > Pedidos por empacar');
		expect(trail(out, 'pedidos-ventas-menu-0')).toBe('Ventas > Pedidos');
		expect(trail(out, 'Pedido-menu-management-0')).toBe('Almacén > Pedidos (almacén)');
	});

	test('admin sin filas: el árbol en memoria también trae Pedidos por empacar', () => {
		const out = reshape_subject_menus(store, [], disabled, true);
		expect(trail(out, 'logistics-pedidos-empaque-menu-0')).toBe('Logística > Pedidos por empacar');
		expect(trail(out, 'pedidos-ventas-menu-0')).toBe('Ventas > Pedidos');
	});

	test('usuario con los menús de Logística: Pedidos por empacar cuelga de Logística, no de Ventas', () => {
		const rows = seeded_rows();
		const logistica = rows.filter(
			(row) => row._ref === 'logistics_menu_root' || row.parent_id === 'id-logistics_menu_root',
		);
		const access = {
			has_user_groups: true,
			menu_ids: logistica.map((row) => row._id),
			models: [],
		};
		const filtered = filter_menus_for_access(rows, access);
		const out = keep_reshaped_menus_for_access(
			filtered,
			reshape_subject_menus(store, filtered, disabled, false),
		);
		expect(trail(out, 'logistics-pedidos-empaque-menu-0')).toBe('Logística > Pedidos por empacar');
		expect(out.some((m) => m.name === 'Ventas')).toBe(false);
	});

	// Árbol de admin con el código previo a este arreglo (93a41c7fa).
	const before_empty = [
		'Almacén /almacen',
		'Almacén > Abonos de fabricación /abono-fabricacion',
		'Almacén > Categorías de producto /product-category',
		'Almacén > Conteo físico /inventory-physical-count',
		'Almacén > Entradas de costo /inventory-cost-entry',
		'Almacén > Existencias por ubicación /inventory-stock-quant',
		'Almacén > Lotes y series /inventory-lot',
		'Almacén > Mínimos y máximos por almacén /inventory-stock-level',
		'Almacén > Movimientos de inventario /inventory-movement',
		'Almacén > Por surtir /pedidos/surtir',
		'Almacén > Productos /products',
		'Almacén > Recepciones /inventory-reception',
		'Almacén > Surtido',
		'Almacén > Surtido > Por surtir /pedidos/surtir',
		'Almacén > Traslados /inventory-movement/traslado',
		'Almacén > Ubicaciones internas /inventory-internal-location',
		'Almacén > Unidades de medida /unit-of-measure',
		'Almacén > Órdenes de fabricación /orden-fabricacion',
		'Logística /logistica',
		'Logística > Bultos /delivery-package',
		'Logística > Cola chofer (carga/entrega) /entregas',
		'Logística > Devoluciones /delivery-return',
		'Logística > Manifiesto de carga /delivery-package/manifiesto',
		'Logística > Mapa de rutas /delivery-route/mapa',
		'Logística > Reparto (chofer) /reparto',
		'Logística > Rutas de entrega /delivery-route',
		'Rastreador/Catálogo de tablas SQL /postgres-table-tracker',
		'Ventas /ventas',
		'Ventas > Abonos de fabricación /abono-fabricacion',
		'Ventas > Contacto /contacto',
		'Ventas > Envíos a comercial /comercial-envio',
		'Ventas > Extras en venta /extras-venta',
		'Ventas > Facturas de proveedor /supplier-invoice',
		'Ventas > Lista de precios /lista-de-precios',
		'Ventas > Pagos a proveedor /supplier-payment',
		'Ventas > Pedidos /pedidos',
		'Ventas > Productos /sku',
		'Ventas > Solicitudes de compra /purchase-request',
		'Ventas > Solicitudes de facturación /invoice-request',
		'Ventas > Órdenes de compra /purchase-order',
		'Ventas > Órdenes de fabricación /orden-fabricacion',
	];
	const before_seeded = before_empty.map((line) =>
		line === 'Ventas > Pedidos /pedidos' ? 'Ventas > Pedidos (almacén) /pedidos' : line,
	);
	const tree = (menus: Array<Record<string, unknown>>) => {
		const by_id = new Map(menus.map((m) => [String(m._id), m]));
		return menus
			.map((m) => {
				const names: string[] = [];
				let cursor: Record<string, unknown> | undefined = m;
				while (cursor) {
					names.unshift(String(cursor.name));
					cursor = cursor.parent_id ? by_id.get(String(cursor.parent_id)) : undefined;
				}
				return `${names.join(' > ')} ${m.path ?? ''}`.trimEnd();
			})
			.sort();
	};
	const tree_diff = (before: string[], after: string[]) => [
		...before.filter((line) => !after.includes(line)).map((line) => `- ${line}`),
		...after.filter((line) => !before.includes(line)).map((line) => `+ ${line}`),
	];

	test('árbol completo antes/después: solo cambian los menús de /pedidos; Ventas tiene un solo «Productos»', () => {
		const seeded = tree(reshape_subject_menus(store, seeded_rows(), disabled, true));
		const empty = tree(reshape_subject_menus(store, [], disabled, true));
		const seeded_diff = tree_diff(before_seeded, seeded);
		const empty_diff = tree_diff(before_empty, empty);
		console.log(['admin con filas sembradas:', ...seeded_diff, 'admin sin filas:', ...empty_diff].join('\n'));
		expect(seeded_diff).toEqual([
			'- Ventas > Pedidos (almacén) /pedidos',
			'+ Almacén > Pedidos (almacén) /pedidos',
			'+ Logística > Pedidos por empacar /pedidos',
			'+ Ventas > Pedidos /pedidos',
		]);
		expect(empty_diff).toEqual([
			'+ Almacén > Pedidos (almacén) /pedidos',
			'+ Logística > Pedidos por empacar /pedidos',
		]);
		for (const lines of [seeded, empty]) {
			expect(lines.filter((line) => line.startsWith('Ventas > Productos '))).toEqual([
				'Ventas > Productos /sku',
			]);
		}
	});
});
