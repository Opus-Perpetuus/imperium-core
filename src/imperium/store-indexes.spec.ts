import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mongo_match_to_sql } from './record-rules.ts';
import {
	calls_page_for_user_sql,
	chat_backfill_sqls,
	chat_index_sqls,
	meetings_page_for_member_sql,
	payload_set_toggle_sql,
	update_versioned_sql,
	created_at_keyset_sql,
	fecha_entrada_keyset_sql,
	history_page_index_sqls,
	max_numeric_expr,
	json_bind_value,
	list_select_sql,
	lookup_index_sqls,
	named_partial_unique_index_sqls,
	populate_lite_select_sql,
	scan_select_sql,
	scan_omit_sql,
	json_array_length_sql,
	INTERACTIVE_MANUAL_CARD_FIELDS,
	CITIZEN_REPORT_STATS_FIELDS,
	TURN_STATS_FIELDS,
	value_counts_sql,
	payload_field_eq_sql,
	payload_lookup_index_sqls,
	unique_index_sqls,
	cobranza_source_unique_migration_sqls,
	COBRANZA_SOURCE_UNIQUE_OLD,
	unwrap_jsonb_string_sql,
	payload_text_expr,
	debug_payload_expr,
	debug_log_filter_sql,
	debug_log_list_select_sql,
	debug_log_related_sql,
	documentation_page_current_sql,
	documentation_page_neighbor_sql,
	documentation_page_order_sql,
	ImperiumStore,
	load_catalog_path,
} from './store.ts';
import { debug_related_route_candidates } from './debug-log-flow.ts';
import { list_projection_keys } from './list-projection.ts';

describe('unique_index_sqls', () => {
	test('indexes a physical column used at login (user.email)', () => {
		const sqls = unique_index_sqls({
			quoted_table: '"core"."user"',
			table_key: 'user',
			fields: ['email'],
			columns: new Set(['id', 'email', 'payload']),
		});
		expect(sqls.length).toBe(1);
		expect(sqls[0]).toContain('CREATE UNIQUE INDEX IF NOT EXISTS');
		expect(sqls[0]).toContain('"email"');
		expect(sqls[0]).not.toContain('payload ->>');
	});

	test('falls back to payload expression when the field is not a column', () => {
		const sqls = unique_index_sqls({
			quoted_table: '"core"."products"',
			table_key: 'products',
			fields: ['codigo'],
			columns: new Set(['id', 'name', 'payload']),
		});
		expect(sqls[0]).toContain("payload ->> 'codigo'");
	});

	test('composite_where adds a partial unique index and is omitted when absent', () => {
		const columns = new Set(['id', 'origen', 'origen_id', 'sub_index', 'payload', 'is_active']);
		const sqls = unique_index_sqls({
			quoted_table: '"subject"."comercial_envio"',
			table_key: 'comercial_envio',
			fields: [],
			composites: [['origen', 'origen_id', 'sub_index']],
			composite_where: 'is_active IS DISTINCT FROM false',
			columns,
		});
		expect(sqls).toEqual([
			'CREATE UNIQUE INDEX IF NOT EXISTS "uq_comercial_envio_origen_origen_id_sub_index" ON "subject"."comercial_envio" ("origen", "origen_id", "sub_index") WHERE is_active IS DISTINCT FROM false',
		]);
		const plain = unique_index_sqls({
			quoted_table: '"subject"."comercial_envio"',
			table_key: 'comercial_envio',
			fields: [],
			composites: [['origen', 'origen_id', 'sub_index']],
			columns,
		});
		expect(plain[0]).not.toContain('WHERE');
	});

	test('skips COUNT companions: skip_total is a documented find_many opt', async () => {
		const { readFileSync } = await import('node:fs');
		const src = readFileSync(new URL('./store.ts', import.meta.url), 'utf8');
		expect(src).toContain('skip_total?: boolean');
		expect(src).toMatch(/if\s*\(\s*!opts\.skip_total\s*\)/);
	});
});

const RECEPTION_IDX = 'inventory_reception_unique_open_purchase_order';

describe('cobranza_source_unique_migration_sqls', () => {
	test('crea los dos únicos parciales y tira el unique viejo en el mismo paso', () => {
		const sqls = cobranza_source_unique_migration_sqls('"subject_control_municipal"."cobranza"');
		expect(sqls).toHaveLength(3);
		expect(sqls[0]).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "uq_cobranza_source_no_agua"');
		expect(sqls[0]).toContain("WHERE source_module IS DISTINCT FROM 'agua'");
		expect(sqls[1]).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "uq_cobranza_agua_open_source"');
		expect(sqls[1]).toContain("source_module = 'agua'");
		expect(sqls[1]).toContain("'PAGADO', 'PAID', 'CANCELADO', 'CANCELED'");
		expect(sqls[2]).toBe(
			`DROP INDEX IF EXISTS "subject_control_municipal"."${COBRANZA_SOURCE_UNIQUE_OLD}"`,
		);
	});
});

describe('named_partial_unique_index_sqls', () => {
	test('recepción abierta única por orden de compra, con el nombre del índice de Mongoose', () => {
		expect(
			named_partial_unique_index_sqls({
				resource: 'inventory-reception',
				quoted_table: '"subject_almacen"."inventory_reception"',
			}),
		).toEqual([
			{
				name: RECEPTION_IDX,
				sql: `CREATE UNIQUE INDEX IF NOT EXISTS "${RECEPTION_IDX}" ON "subject_almacen"."inventory_reception" (purchase_order) WHERE is_active = true AND estado IN ('pendiente', 'parcial')`,
			},
		]);
		expect(named_partial_unique_index_sqls({ resource: 'products', quoted_table: '"x"."products"' })).toEqual([]);
	});
});

describe('ensure_unique_indexes: únicos parciales con nombre', () => {
	const warn = spyOn(console, 'warn').mockImplementation(() => {});
	afterEach(() => warn.mockClear());

	function store_with(fail: (sql: string) => unknown) {
		const sqls: string[] = [];
		const unsafe = async (text: string) => {
			sqls.push(text);
			const err = fail(text);
			if (err) throw err;
			return [];
		};
		const sql = {
			unsafe,
			begin: async (fn: (tx: { unsafe: typeof unsafe }) => Promise<unknown>) => fn({ unsafe }),
		} as unknown as Bun.SQL;
		return { store: new ImperiumStore(sql, load_catalog_path()), sqls };
	}

	test('emite el CREATE idempotente sobre la tabla real en cada arranque', async () => {
		const { store, sqls } = store_with(() => null);
		await store.ensure_unique_indexes();
		await store.ensure_unique_indexes();
		const emitted = sqls.filter((sql) => sql.includes(RECEPTION_IDX));
		expect(emitted).toHaveLength(2);
		expect(emitted[0]).toBe(emitted[1]);
		expect(emitted[0]).toStartWith('CREATE UNIQUE INDEX IF NOT EXISTS');
		expect(emitted[0]).toContain(` ON ${store.qt('inventory-reception')} `);
		expect(warn).not.toHaveBeenCalled();
	});

	test('un fallo (duplicados) se registra con el nombre del índice y no lanza', async () => {
		const { store } = store_with((sql) =>
			sql.includes(RECEPTION_IDX)
				? Object.assign(new Error('could not create unique index'), { errno: '23505' })
				: null,
		);
		await expect(store.ensure_unique_indexes()).resolves.toBeUndefined();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0]?.[0])).toContain(RECEPTION_IDX);
		expect(String(warn.mock.calls[0]?.[0])).toContain('could not create unique index');
	});

	test('sin la tabla (almacén no instalado) no registra nada', async () => {
		const { store } = store_with((sql) =>
			sql.includes(RECEPTION_IDX) ? Object.assign(new Error('relation does not exist'), { errno: '42P01' }) : null,
		);
		await store.ensure_unique_indexes();
		expect(warn).not.toHaveBeenCalled();
	});
});

describe('lookup_index_sqls', () => {
	test('adds a btree on user.email even when unique cannot be created', () => {
		const sqls = lookup_index_sqls({
			quoted_table: '"core"."user"',
			table_key: 'user',
			fields: ['email'],
			columns: new Set(['id', 'email', 'payload']),
		});
		expect(sqls.length).toBe(1);
		expect(sqls[0]).toContain('CREATE INDEX IF NOT EXISTS');
		expect(sqls[0]).toContain('"email"');
		expect(sqls[0]).not.toContain('UNIQUE');
	});
});

describe('payload_lookup_index_sqls', () => {
	test('indexes documentId inside history payload JSONB', () => {
		const sqls = payload_lookup_index_sqls({
			quoted_table: '"core"."document_change_history"',
			table_key: 'document_change_history',
			fields: ['documentId', 'modelName'],
		});
		expect(sqls.length).toBe(2);
		expect(sqls[0]).toContain("payload ->> 'documentId'");
		expect(sqls[1]).toContain("payload ->> 'modelName'");
		expect(sqls[0]).toContain('CREATE INDEX IF NOT EXISTS');
	});
});

describe('sargable payload predicates', () => {
	test('equality is a single payload ->> so the btree can be used', () => {
		const sql = payload_field_eq_sql('documentId', '$1');
		expect(sql).toBe("payload ->> 'documentId' = $1::text");
		expect(sql).not.toContain('jsonb_typeof');
		expect(sql).not.toContain('COALESCE');
	});

	test('map coordinates match physical text or lat/lon columns', () => {
		const params: unknown[] = [];
		const sql = mongo_match_to_sql(
			{
				$or: [
					{
						$and: [
							{ delivery_address_coordinates: { $exists: true } },
							{ delivery_address_coordinates: { $ne: '' } },
						],
					},
					{ $and: [{ latitude: { $exists: true } }, { longitude: { $exists: true } }] },
				],
			},
			new Set(['id', 'delivery_address_coordinates', 'latitude', 'longitude', 'payload']),
			params,
		);
		expect(sql).toContain('"delivery_address_coordinates" IS NOT NULL');
		expect(sql).toContain('"latitude" IS NOT NULL');
		expect(sql).toContain('"longitude" IS NOT NULL');
		expect(sql).toContain(' OR ');
		expect(sql).not.toContain('payload ->>');
		expect(params).toEqual(['']);
	});

	test('delivery_route present uses the physical column, not payload', () => {
		const params: unknown[] = [];
		const sql = mongo_match_to_sql(
			{
				$and: [{ delivery_route: { $exists: true } }, { delivery_route: { $ne: '' } }],
			},
			new Set(['id', 'delivery_route', 'payload']),
			params,
		);
		expect(sql).toContain('"delivery_route" IS NOT NULL');
		expect(sql).toContain('"delivery_route" IS DISTINCT FROM');
		expect(sql).not.toContain('payload ->>');
		expect(params).toEqual(['']);
	});

	test('mongo_match extracts payload without a double-decode wrapper', () => {
		const params: unknown[] = [];
		const sql = mongo_match_to_sql({ documentId: 'cfg-1' }, new Set(['id', 'payload']), params);
		expect(sql).toContain("payload ->> 'documentId'");
		expect(sql).not.toContain('jsonb_typeof');
		expect(sql).not.toContain('COALESCE');
		expect(params).toEqual(['cfg-1']);
	});

	test('q search does not cast the whole payload to text', async () => {
		const { readFileSync } = await import('node:fs');
		const src = readFileSync(new URL('./store.ts', import.meta.url), 'utf8');
		expect(src).not.toContain('payload::text ILIKE');
		expect(src).toContain('search_field');
	});
});

describe('created_at_keyset_sql', () => {
	test('compares the TEXT pair without a timestamptz cast', () => {
		const sql = created_at_keyset_sql('$3', '$4');
		expect(sql).toBe('(created_at, id) > ($3, $4)');
		expect(sql).not.toContain('timestamptz');
		expect(sql).not.toContain('::');
	});

	test('pages backwards from the newest with the same pair', () => {
		expect(created_at_keyset_sql('$1', '$2', '<')).toBe('(created_at, id) < ($1, $2)');
	});
});

describe('chat_index_sqls', () => {
	const sqls_for = (resource: string, table_key: string) =>
		chat_index_sqls({ resource, quoted_table: `"subject_configuracion"."${table_key}"`, table_key });

	test('messages: sync by conversation, expiry sweep, guest idempotency, quotes of a deleted message and story contacts', () => {
		expect(sqls_for('messages', 'messages')).toEqual([
			'CREATE INDEX IF NOT EXISTS "ix_messages_conversation_updated" ON "subject_configuracion"."messages" (conversation_id, updated_at)',
			'CREATE INDEX IF NOT EXISTS "ix_messages_expires" ON "subject_configuracion"."messages" (expires_at) WHERE expires_at IS NOT NULL',
			'CREATE INDEX IF NOT EXISTS "ix_messages_expire_due" ON "subject_configuracion"."messages" (expires_at, id) WHERE expires_at IS NOT NULL AND state IS NULL AND is_active IS DISTINCT FROM false',
			'CREATE UNIQUE INDEX IF NOT EXISTS "uq_messages_guest_client" ON "subject_configuracion"."messages" (conversation_id, client_id) WHERE sender_user_id IS NULL',
			`CREATE INDEX IF NOT EXISTS "ix_messages_reply_to" ON "subject_configuracion"."messages" ((payload ->> 'replyToMessageId')) WHERE (payload ->> 'replyToMessageId') IS NOT NULL`,
			`CREATE INDEX IF NOT EXISTS "ix_messages_backfill_pending" ON "subject_configuracion"."messages" ((payload ->> 'conversationKey')) WHERE conversation_id IS NULL AND is_active IS DISTINCT FROM false AND payload ->> 'sourceType' = 'chat' AND payload ->> 'conversationKey' <> ''`,
			'CREATE INDEX IF NOT EXISTS "ix_messages_sender_conversation" ON "subject_configuracion"."messages" (sender_user_id, conversation_id)',
		]);
	});

	test('inbox, members, audit, scheduled, saved and stories pages', () => {
		const all = [
			...sqls_for('chat-conversations', 'chat_conversations'),
			...sqls_for('chat-members', 'chat_members'),
			...sqls_for('chat-audit', 'chat_audit'),
			...sqls_for('chat-scheduled', 'chat_scheduled'),
			...sqls_for('chat-saved', 'chat_saved'),
			...sqls_for('chat-stories', 'chat_stories'),
		].map((sql) => sql.replace(/^CREATE INDEX IF NOT EXISTS "([^"]+)" ON "[^"]+"\."([^"]+)" /, '$1 $2 '));
		expect(all).toEqual([
			'ix_chat_conversations_inbox chat_conversations (last_message_at DESC, id DESC)',
			'ix_chat_members_user_state chat_members (user_id, state)',
			'ix_chat_members_conversation_state chat_members (conversation_id, state)',
			'ix_chat_audit_conversation_created chat_audit (conversation_id, created_at DESC)',
			'ix_chat_scheduled_state_send chat_scheduled (state, send_at)',
			'ix_chat_saved_state_remind chat_saved (state, remind_at)',
			'ix_chat_stories_expires chat_stories (expires_at)',
			'ix_chat_stories_expire_due chat_stories (expires_at, id) WHERE expires_at IS NOT NULL AND state IS NULL AND is_active IS DISTINCT FROM false',
			'ix_chat_stories_author_expires chat_stories (author_id, expires_at)',
		]);
	});

	test('mentions: the Activity inbox per person, newest first, and its rows by message', () => {
		expect(sqls_for('mentions', 'mentions')).toEqual([
			`CREATE INDEX IF NOT EXISTS "ix_mentions_recipient_created" ON "subject_configuracion"."mentions" ((payload ->> 'mentionedUserId'), created_at DESC, id DESC)`,
			`CREATE INDEX IF NOT EXISTS "ix_mentions_message" ON "subject_configuracion"."mentions" ((payload ->> 'messageId')) WHERE (payload ->> 'messageId') IS NOT NULL`,
		]);
	});

	test('notifications: each person bell, newest first (contract §1.12)', () => {
		expect(sqls_for('notifications', 'notifications')).toEqual([
			`CREATE INDEX IF NOT EXISTS "ix_notifications_recipient_created" ON "subject_configuracion"."notifications" ((payload ->> 'recipientId'), created_at DESC)`,
		]);
	});

	test('a chat upload is unique per owner and client_upload_id while active; unbound ones and shared files have their own', () => {
		expect(sqls_for('attachment-management', 'attachment_management')).toEqual([
			`CREATE UNIQUE INDEX IF NOT EXISTS "uq_attachment_management_chat_upload" ON "subject_configuracion"."attachment_management" (created_by_id, (payload #>> '{chatUpload,clientUploadId}')) WHERE payload -> 'chatUpload' IS NOT NULL AND is_active IS DISTINCT FROM false`,
			`CREATE INDEX IF NOT EXISTS "ix_attachment_management_chat_pending" ON "subject_configuracion"."attachment_management" (created_at) WHERE payload -> 'chatUpload' IS NOT NULL AND COALESCE(related_record_id, '') = '' AND is_active IS DISTINCT FROM false`,
			`CREATE INDEX IF NOT EXISTS "ix_attachment_management_chat_file" ON "subject_configuracion"."attachment_management" (name_stored) WHERE related_model IN ('Message', 'messages', 'ChatConversation', 'ChatStory', 'ChatScheduled')`,
		]);
	});

	test('calls: the live partial, one live call per conversation, participants by GIN, conversation, meeting and history', () => {
		expect(sqls_for('chat-calls', 'chat_calls')).toEqual([
			`CREATE INDEX IF NOT EXISTS "ix_chat_calls_live" ON "subject_configuracion"."chat_calls" (state) WHERE state IN ('ringing', 'active')`,
			`CREATE UNIQUE INDEX IF NOT EXISTS "uq_chat_calls_live_conversation" ON "subject_configuracion"."chat_calls" (conversation_id) WHERE state IN ('ringing', 'active') AND meeting_id IS NULL`,
			`CREATE INDEX IF NOT EXISTS "ix_chat_calls_participants" ON "subject_configuracion"."chat_calls" USING gin ((payload -> 'participantIds') jsonb_path_ops)`,
			'CREATE INDEX IF NOT EXISTS "ix_chat_calls_conversation_started" ON "subject_configuracion"."chat_calls" (conversation_id, started_at DESC)',
			'CREATE INDEX IF NOT EXISTS "ix_chat_calls_meeting" ON "subject_configuracion"."chat_calls" (meeting_id)',
			'CREATE INDEX IF NOT EXISTS "ix_chat_calls_created" ON "subject_configuracion"."chat_calls" (created_at DESC, id DESC)',
		]);
	});

	test('meetings, attendance, questions and transcripts', () => {
		const all = [
			...sqls_for('chat-meetings', 'chat_meetings'),
			...sqls_for('chat-meeting-attendance', 'chat_meeting_attendance'),
			...sqls_for('chat-meeting-questions', 'chat_meeting_questions'),
			...sqls_for('chat-meeting-transcripts', 'chat_meeting_transcripts'),
		].map((sql) => sql.replace(/^CREATE INDEX IF NOT EXISTS "([^"]+)" ON "[^"]+"\."([^"]+)" /, '$1 $2 '));
		expect(all).toEqual([
			`ix_chat_meetings_members chat_meetings USING gin ((payload -> 'memberIds') jsonb_path_ops)`,
			'ix_chat_meetings_next_start chat_meetings (next_start_at)',
			'ix_chat_meetings_host chat_meetings (host_id)',
			`ix_chat_meetings_recurring_due chat_meetings (next_start_at, id) WHERE state IS DISTINCT FROM 'cancelled' AND is_active IS DISTINCT FROM false AND jsonb_typeof(payload -> 'recurrence') = 'object' AND COALESCE(payload ->> 'recurrenceDone', 'false') <> 'true'`,
			'ix_chat_meeting_attendance_meeting chat_meeting_attendance (meeting_id)',
			'ix_chat_meeting_questions_call_created chat_meeting_questions (call_id, created_at)',
			'ix_chat_meeting_transcripts_call_seq chat_meeting_transcripts (call_id, seq)',
		]);
	});

	test('other resources get nothing', () => {
		expect(sqls_for('products', 'products')).toEqual([]);
		expect(sqls_for('chat-reactions', 'chat_reactions')).toEqual([]);
	});
});

describe('escritura versionada y páginas de llamadas y reuniones', () => {
	test('update_versioned compara v, lo sube y escribe las columnas físicas en orden', () => {
		const sql = update_versioned_sql('"c"', ['ended_at', 'started_at']);
		expect(sql).toContain('state = COALESCE($3::text, state), "ended_at" = $6, "started_at" = $7,');
		expect(sql).toContain("payload = COALESCE(payload, '{}'::jsonb) || $4::jsonb || jsonb_build_object('v', $2::int + 1)");
		expect(sql).toContain("WHERE id = $1 AND COALESCE((payload ->> 'v')::int, 0) = $2::int AND is_active IS DISTINCT FROM false");
		expect(update_versioned_sql('"c"', [])).toContain('state = COALESCE($3::text, state), \n');
	});

	test('payload_set_toggle cambia el arreglo sobre la fila vigente y cuenta su largo si se pide', () => {
		const plain = payload_set_toggle_sql('"q"', null);
		expect(plain).toContain("COALESCE($4::boolean, NOT (COALESCE(payload -> $2::text, '[]'::jsonb) ? $3::text))");
		expect(plain).toContain("COALESCE(payload -> $2::text, '[]'::jsonb) - $3::text");
		expect(plain).not.toContain('jsonb_array_length');
		expect(payload_set_toggle_sql('"q"', 'votes')).toContain(", 'votes', jsonb_array_length(");
	});

	test('el historial de llamadas filtra por el GIN de participantIds y pagina por keyset, sin OFFSET', () => {
		const first = calls_page_for_user_sql('"c"', { user_id: 'u', limit: 21 });
		expect(first.sql).toBe(
			`SELECT * FROM "c" WHERE (payload -> 'participantIds') @> jsonb_build_array($1::text) AND is_active IS DISTINCT FROM false ORDER BY created_at DESC, id DESC LIMIT $2`,
		);
		expect(first.params).toEqual(['u', 21]);
		const next = calls_page_for_user_sql('"c"', { user_id: 'u', cursor: { at: 'a', id: 'i' }, limit: 21 });
		expect(next.sql).toContain('(created_at, id) < ($3, $4)');
		expect(next.params).toEqual(['u', 21, 'a', 'i']);
		expect(next.sql).not.toContain('OFFSET');
	});

	test('las reuniones de un miembro: próximas ascendentes; salas y pasadas descendentes', () => {
		const query = { user_id: 'u', since: 's', cursor: { at: 'a', id: 'i' }, limit: 11 };
		const proximas = meetings_page_for_member_sql('"m"', { ...query, scope: 'proximas' }).sql;
		expect(proximas).toContain(`(payload -> 'memberIds') @> jsonb_build_array($1::text)`);
		expect(proximas).toContain('next_start_at >= $3');
		expect(proximas).toContain('(next_start_at, id) > ($4, $5)');
		expect(proximas).toContain('ORDER BY next_start_at ASC, id ASC LIMIT $2');
		const salas = meetings_page_for_member_sql('"m"', { ...query, scope: 'salas' }).sql;
		expect(salas).toContain(`payload ->> 'persistent' = 'true'`);
		expect(salas).toContain('(created_at, id) < ($3, $4)');
		expect(salas).toContain('ORDER BY created_at DESC, id DESC LIMIT $2');
		const pasadas = meetings_page_for_member_sql('"m"', { ...query, scope: 'pasadas' }).sql;
		expect(pasadas).toContain(`(state = 'cancelled' OR next_start_at IS NULL OR next_start_at < $3)`);
		expect(pasadas).toContain('(COALESCE(next_start_at, created_at), id) < ($4, $5)');
		for (const sql of [proximas, salas, pasadas]) expect(sql).not.toContain('OFFSET');
	});
});

describe('chat_backfill_sqls', () => {
	const sqls = chat_backfill_sqls({ messages: '"m"', conversations: '"c"', members: '"b"' });

	test('batches pending keys with the WHERE as cursor, never OFFSET', () => {
		expect(sqls.pending_keys).toContain('m.conversation_id IS NULL');
		expect(sqls.pending_keys).toContain('ORDER BY 1 LIMIT $1');
		for (const sql of Object.values(sqls)) expect(sql).not.toContain('OFFSET');
	});

	test('numbers each conversation after its last_seq by (created_at, id), under a row lock', () => {
		expect(sqls.lock).toContain('FOR UPDATE');
		expect(sqls.messages).toContain('COALESCE(c.last_seq, 0) + row_number() OVER (PARTITION BY c.id ORDER BY m.created_at, m.id)');
	});

	test('search_field drops diacritics like the chat search', () => {
		expect(sqls.messages).toContain('normalize(');
		expect(sqls.messages).toContain('NFD');
		expect(sqls.messages).toContain('[\u0300-\u036f]');
	});
});

describe('fecha_entrada_keyset_sql', () => {
	test('compares the TEXT triple without a timestamptz cast', () => {
		const sql = fecha_entrada_keyset_sql('$1', '$2', '$3');
		expect(sql).toBe('(fecha_entrada, created_at, id) > ($1, $2, $3)');
		expect(sql).not.toContain('timestamptz');
	});
});

describe('max_numeric_expr', () => {
	test('aggregates digits or a trailing number without hydrating rows', () => {
		const sql = max_numeric_expr('"consecutivo"');
		expect(sql).toContain('MAX(CASE');
		expect(sql).toContain('"consecutivo"::numeric');
		expect(sql).toContain('regexp_match');
	});
});

describe('history_page_index_sqls', () => {
	test('covers documentId plus created_at for the history LIMIT page', () => {
		const [sql] = history_page_index_sqls({
			quoted_table: '"core"."document_change_history"',
			table_key: 'document_change_history',
		});
		expect(sql).toContain("payload ->> 'documentId'");
		expect(sql).toContain('created_at DESC');
		expect(sql).toContain('CREATE INDEX IF NOT EXISTS');
	});
});

describe('list_select_sql', () => {
	const cols = new Set([
		'id',
		'name',
		'description',
		'is_active',
		'ref',
		'custom_data',
		'payload',
		'created_at',
		'updated_at',
		'existencia',
	]);

	test('returns null when the resource has no list projection', () => {
		expect(list_select_sql('no-such-resource', cols)).toBeNull();
	});

	test('selects physical list columns and a slim payload, not star', () => {
		const sql = list_select_sql('products', cols);
		expect(sql).toBeTruthy();
		expect(sql).toContain('"id"');
		expect(sql).toContain('"existencia"');
		expect(sql).toContain('jsonb_object_agg');
		expect(sql).toContain("'costoVenta'");
		expect(sql).not.toBe('*');
		expect(list_projection_keys('products')).toContain('existencia');
	});

	test('keeps pedidos partidas out of the slim payload', () => {
		const sql = list_select_sql('pedidos', cols);
		expect(sql).toContain("'folio'");
		expect(sql).not.toContain("'partidas'");
		expect(sql).not.toContain("'articulos'");
	});

	test('keeps decorate keys that finalize_rows reads before projecting', () => {
		const reception = list_select_sql('inventory-reception', cols);
		expect(reception).toContain("'articulos'");
		expect(reception).toContain("'purchase_order'");
		const count = list_select_sql('inventory-physical-count', cols);
		expect(count).toContain("'lineas'");
	});

	test('citizen-report Folio column coalesces empty SQL name from payload', () => {
		const citizen_cols = new Set([
			...cols,
			'citizen_name',
			'priority',
			'status',
			'sequence',
		]);
		const sql = list_select_sql('citizen-report', citizen_cols);
		expect(sql).toBeTruthy();
		expect(sql).toContain('NULLIF');
		expect(sql).toMatch(/COALESCE/i);
		expect(sql).toMatch(/payload/i);
		expect(sql).toMatch(/->>'name'|->> 'name'/);
	});
});

describe('populate_lite_select_sql', () => {
	test('selects id and name, not star', () => {
		const sql = populate_lite_select_sql(
			new Set(['id', 'name', 'description', 'payload', 'existencia']),
		);
		expect(sql).toContain('"id"');
		expect(sql).toContain('"name"');
		expect(sql).toContain("'name'");
		expect(sql).not.toContain('"existencia"');
		expect(sql).not.toBe('*');
	});

	test('fills empty physical name from payload so assigned-to lists people', () => {
		const sql = populate_lite_select_sql(
			new Set(['id', 'name', 'payload']),
		);
		expect(sql).toContain('COALESCE');
		expect(sql).toMatch(/->>'name'|->> 'name'/);
	});
});

describe('scan_select_sql', () => {
	test('keeps id and the requested payload key, not star', () => {
		const sql = scan_select_sql(
			new Set(['id', 'created_at', 'payload', 'is_active', 'existencia']),
			['estado'],
		);
		expect(sql).toContain('"id"');
		expect(sql).toContain("'estado'");
		expect(sql).not.toContain('"existencia"');
		expect(sql).not.toBe('*');
	});

	test('price-list offline cards keep product and drop the rest of payload', () => {
		const sql = scan_select_sql(
			new Set(['id', 'name', 'iva', 'product', 'payload', 'created_at', 'is_active']),
			['name', 'iva', 'product', 'productos'],
		);
		expect(sql).toContain('"name"');
		expect(sql).toContain('"iva"');
		expect(sql).toContain('"product"');
		expect(sql).toContain("'productos'");
		expect(sql).not.toBe('*');
	});

	test('view baseline cards keep assignment keys and drop table_configs', () => {
		const sql = scan_select_sql(
			new Set(['id', 'name', 'scope', 'is_template', 'appearance', 'payload', 'updated_at', 'is_active', 'created_at']),
			['created_by', 'scope', 'is_template', 'assigned_user_ids', 'assigned_user_group_ids', 'updated_at'],
		);
		expect(sql).toContain('"scope"');
		expect(sql).toContain("'assigned_user_ids'");
		expect(sql).not.toContain("'table_configs'");
		expect(sql).not.toContain('"appearance"');
		expect(sql).not.toBe('*');
	});

	test('sku offline omit drops lotes from payload without selecting star', () => {
		const sql = scan_omit_sql(
			new Set(['id', 'name', 'puedoVenderlo', 'payload', 'is_active', 'created_at']),
			['produccion', 'existenciaAlmacenes', 'lotes', 'proveedores'],
		);
		expect(sql).toContain('"name"');
		expect(sql).toContain('"puedoVenderlo"');
		expect(sql).toContain('NOT IN');
		expect(sql).toContain("'lotes'");
		expect(sql).toContain("'produccion'");
		expect(sql).not.toBe('*');
	});

	test('increment consolidate cards keep grouping keys and drop search_field', () => {
		const sql = scan_select_sql(
			new Set([
				'id',
				'name',
				'search_field',
				'payload',
				'created_at',
				'is_active',
				'_unique_string_reference',
				'current_sequence',
				'current_real_value',
			]),
			['_unique_string_reference', 'current_sequence', 'current', 'valor', 'current_real_value'],
		);
		expect(sql).toContain('"_unique_string_reference"');
		expect(sql).toContain('"current_sequence"');
		expect(sql).toContain("'current'");
		expect(sql).toContain("'valor'");
		expect(sql).not.toContain('"search_field"');
		expect(sql).not.toContain("'search_field'");
		expect(sql).not.toBe('*');
	});

	test('citizen report stats keep kpi keys and drop search_field', () => {
		const sql = scan_select_sql(
			new Set([
				'id',
				'name',
				'search_field',
				'payload',
				'created_at',
				'updated_at',
				'is_active',
				'status',
				'priority',
				'employee_taken_the_report',
				'assinged_to',
				'department',
				'reporting_medium',
				'citizen_report_problem',
				'borough',
				'report_coordinates',
				'latitude',
				'longitude',
				'citizen_phone',
				'citizen_name',
				'evidence_before_images',
				'report_description',
			]),
			CITIZEN_REPORT_STATS_FIELDS,
		);
		expect(sql).toContain('"status"');
		expect(sql).toContain('"priority"');
		expect(sql).toContain('"name"');
		expect(sql).toContain('"assinged_to"');
		expect(sql).toContain('"citizen_phone"');
		expect(sql).toContain('"citizen_name"');
		expect(sql).toContain('"updated_at"');
		expect(sql).not.toContain('"search_field"');
		expect(sql).not.toContain('"evidence_before_images"');
		expect(sql).not.toContain('"report_description"');
		expect(sql).toContain("'{}'::jsonb");
		expect(sql).not.toContain('jsonb_each');
		expect(sql).not.toBe('*');
	});

	test('turn stats cards keep box/service keys and drop search_field', () => {
		const sql = scan_select_sql(
			new Set([
				'id',
				'name',
				'search_field',
				'payload',
				'created_at',
				'is_active',
				'assigned_box',
				'services',
				'customer_type',
				'status',
				'state',
				'time_box',
				'time',
			]),
			TURN_STATS_FIELDS,
		);
		expect(sql).toContain('"assigned_box"');
		expect(sql).toContain('"services"');
		expect(sql).toContain('"customer_type"');
		expect(sql).toContain('"time_box"');
		expect(sql).toContain('"status"');
		expect(sql).not.toContain("'service_type'");
		expect(sql).not.toContain('"search_field"');
		expect(sql).not.toContain("'search_field'");
		expect(sql).toContain("'{}'::jsonb");
		expect(sql).not.toContain('jsonb_each');
		expect(sql).not.toBe('*');
	});

	test('interactive-manual cards keep assignment keys and drop steps', () => {
		const sql = scan_select_sql(
			new Set(['id', 'name', 'description', 'payload', 'created_at', 'is_active']),
			INTERACTIVE_MANUAL_CARD_FIELDS,
		);
		expect(sql).toContain('"name"');
		expect(sql).toContain("'icon'");
		expect(sql).toContain("'assigned_user_ids'");
		expect(sql).toContain("'assigned_group_ids'");
		expect(sql).not.toContain("'steps'");
		expect(sql).not.toBe('*');
	});

	test('documentation cards keep markdown content out of the slim payload', () => {
		const sql = scan_select_sql(
			new Set(['id', 'name', 'is_active', 'payload', 'created_at']),
			[
				'title',
				'name',
				'slug',
				'section',
				'folder_path',
				'metadata',
				'order',
				'is_root_page',
				'parent_hierarchy',
				'headings',
				'description',
			],
		);
		expect(sql).toContain('"name"');
		expect(sql).toContain("'slug'");
		expect(sql).toContain("'metadata'");
		expect(sql).not.toContain("'content'");
		expect(sql).not.toBe('*');
	});
});

describe('value_counts_sql', () => {
	test('groups one scalar expression without selecting star', () => {
		const sql = value_counts_sql('"subject_ventas"."pedidos"', '"estado"', true);
		expect(sql).toContain('GROUP BY 1');
		expect(sql).toContain('COUNT(*)');
		expect(sql).toContain("'-'");
		expect(sql).not.toContain('SELECT *');
		expect(sql).not.toContain('is_active IS DISTINCT FROM false');
	});

	test('acota el conteo con el alcance que recibe', () => {
		const sql = value_counts_sql('"s"."t"', '"estado"', false, '(related_model NOT IN ($1))');
		expect(sql).toContain('WHERE is_active IS DISTINCT FROM false AND (related_model NOT IN ($1)) AND "estado" IS NOT NULL');
	});
});

describe('payload_text_expr', () => {
	test('unwraps string-wrapped jsonb and walks dotted paths', () => {
		const simple = payload_text_expr('level');
		expect(simple).toContain('jsonb_typeof');
		expect(simple).toContain("->> 'level'");
		const dotted = payload_text_expr('origin.file');
		expect(dotted).toContain("#>> '{origin,file}'");
	});
});

describe('documentation_page neighbor sql', () => {
	test('looks up current slug and one neighbor without selecting the catalog', () => {
		const current_params: unknown[] = [];
		const current = documentation_page_current_sql(current_params, {
			slug: 'como-usar',
			folder: 'docs',
			section: 'general',
		});
		expect(current).toContain("->> 'slug'");
		expect(current).toContain("->> 'folder_path'");
		expect(current_params).toEqual(['como-usar', 'docs', 'general']);
		const neighbor_params: unknown[] = [];
		const neighbor = documentation_page_neighbor_sql('next', neighbor_params, {
			section: 'general',
			order: 2,
			id: 'abc',
		});
		expect(neighbor).toContain('LIMIT 1');
		expect(neighbor).toContain("->> 'section'");
		expect(neighbor).not.toContain('SELECT *');
		expect(neighbor).not.toContain("'order'::numeric");
		expect(neighbor_params).toEqual(['general', 2, 'abc']);
	});

	test('casts the extracted order value, not the json key', () => {
		const sql = documentation_page_order_sql();
		expect(sql).toContain(')::numeric');
		expect(sql).not.toContain("'order'::numeric");
		expect(sql).toContain('::numeric');
	});
});

describe('debug_payload_expr', () => {
	test('reads payload object keys without a CASE unwrap', () => {
		expect(debug_payload_expr('level')).toBe("(payload ->> 'level')");
		expect(debug_payload_expr('origin.file')).toBe("(payload #>> '{origin,file}')");
		expect(debug_payload_expr('level')).not.toContain('jsonb_typeof');
	});
});

describe('debug_log_list_select_sql', () => {
	test('projects console cards without call_stack or star', () => {
		const sql = debug_log_list_select_sql();
		expect(sql).toContain('left(');
		expect(sql).toContain('request_context');
		expect(sql).toContain('response_message');
		expect(sql).not.toContain('call_stack');
		expect(sql).not.toContain('user_agent');
		expect(sql).not.toContain('SELECT *');
	});
});

describe('debug_log_filter_sql', () => {
	test('filters level and dates without selecting star', () => {
		const params: unknown[] = [];
		const sql = debug_log_filter_sql(
			{
				levels: ['error', 'request'],
				search: '',
				user: '',
				origin_file: '',
				request_results: [],
				date_from: '2026-01-01T00:00:00.000Z',
				date_to: '2026-01-02T00:00:00.000Z',
			},
			params,
		);
		expect(sql).toContain('WHERE');
		expect(sql).toContain("payload ->> 'level'");
		expect(sql).not.toContain('jsonb_typeof');
		expect(sql).toContain('created_at >=');
		expect(sql).not.toContain('SELECT *');
		expect(params).toEqual(['error', 'request', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z']);
	});
});

describe('debug_log_related_sql', () => {
	test('filters route candidates, method, status and window without selecting star', () => {
		const params: unknown[] = [];
		const sql = debug_log_related_sql(
			{
				routes: ['/pedidos', '/api/pedidos'],
				method: 'GET',
				status_code: 404,
				created_after: '2026-08-28T00:00:00.000Z',
				created_before: '2026-08-28T00:00:30.000Z',
			},
			params,
		);
		expect(sql).toContain('WHERE');
		expect(sql).toContain("payload ->> 'level'");
		expect(sql).not.toContain('jsonb_typeof');
		expect(sql).toContain("#>> '{request_context,route}'");
		expect(sql).toContain("#>> '{request_context,method}'");
		expect(sql).toContain("#>> '{request_context,response,status_code}'");
		expect(sql).toContain('created_at >=');
		expect(sql).toContain('created_at <=');
		expect(sql).not.toContain('SELECT *');
		expect(params).toEqual([
			'error',
			'request',
			'2026-08-28T00:00:00.000Z',
			'2026-08-28T00:00:30.000Z',
			'/pedidos',
			'/api/pedidos',
			'GET',
			'404',
		]);
	});

	test('related route candidates keep /api and stripped forms', () => {
		expect(debug_related_route_candidates('/api/pedidos')).toEqual(['/api/pedidos', '/pedidos']);
		expect(debug_related_route_candidates('/pedidos')).toEqual(['/pedidos', '/api/pedidos']);
		expect(debug_related_route_candidates('https://app.local/api/foo?x=1')).toEqual([
			'/api/foo?x=1',
			'/foo?x=1',
		]);
	});
});

describe('json_array_length_sql', () => {
	test('counts a payload array without selecting the array', () => {
		const sql = json_array_length_sql('steps');
		expect(sql).toContain('jsonb_array_length');
		expect(sql).toContain("-> 'steps'");
		expect(sql).toContain("jsonb_typeof");
		expect(sql).not.toContain('SELECT *');
	});
});

describe('json_bind_value', () => {
	test('passes objects through so Bun.SQL does not wrap them as jsonb strings', () => {
		expect(json_bind_value({ documentId: 'cfg-1' })).toEqual({ documentId: 'cfg-1' });
		expect(typeof json_bind_value({ documentId: 'cfg-1' })).toBe('object');
	});

	test('coerces numbers and booleans to JSON text so $n::jsonb is not integer', () => {
		expect(json_bind_value(1)).toBe('1');
		expect(json_bind_value(0)).toBe('0');
		expect(json_bind_value(12.5)).toBe('12.5');
		expect(json_bind_value(true)).toBe('true');
		expect(json_bind_value(false)).toBe('false');
		expect(json_bind_value(null)).toBeNull();
	});
});

describe('unwrap_jsonb_string_sql', () => {
	test('rewrites string-wrapped jsonb in id batches', () => {
		const sql = unwrap_jsonb_string_sql('"core"."document_change_history"', 'payload');
		expect(sql).toContain('#>>');
		expect(sql).toContain("jsonb_typeof");
		expect(sql).toContain('LIMIT 1000');
		expect(sql).toContain('RETURNING');
	});
});
