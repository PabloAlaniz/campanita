/**
 * Almacenes sobre Cloudflare D1.
 *
 * No importan nada de Cloudflare: usan la forma mínima de la API de D1
 * (`D1Like`), así que sirve el binding de un Worker tal cual.
 *
 * Las tablas se crean con `createSchema()` o copiando las sentencias de
 * `d1Schema()` a una migración.
 */
import {
  byCodePoint,
  checkCap,
  checkLimit,
  StoreError,
  toMs,
  type AddResult,
  type FeedPage,
  type FeedQuery,
  type Notification,
} from '../core/inbox.js';
import type { QuietHours } from '../core/quiet.js';
import type { Change, Draft, Overrides } from '../core/types.js';
import type {
  DeliveryEntry,
  DeliveryLogStore,
  DeliveryOutcome,
  NotificationStore,
  PreferenceStore,
  QuietHoursStore,
} from '../ports.js';

/** Lo que los almacenes usan de una sentencia preparada de D1. */
export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number } }>;
}

/** Lo que los almacenes usan de una base D1. El binding de un Worker la cumple. */
export interface D1Like {
  prepare(sql: string): D1StatementLike;
  /** Corre las sentencias en una transacción: todas o ninguna. */
  batch(statements: D1StatementLike[]): Promise<unknown>;
}

const TABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NOTIFICATIONS = 'campanita_notifications';
const PREFERENCES = 'campanita_preferences';
const QUIET_HOURS = 'campanita_quiet_hours';
const DELIVERIES = 'campanita_deliveries';
const COLUMNS =
  'id, recipient_id, type, category, title, body, action_url, payload, scope, dedupe_key, created_at_ms, read_at_ms, expires_at_ms, locale';

function checkTable(table: string): string {
  if (!TABLE.test(table)) throw new TypeError('el nombre de la tabla tiene que ser un identificador');
  return table;
}

/**
 * Las sentencias que crean las tablas y los índices, para copiar a una
 * migración. El texto se compara byte a byte (la colación por omisión de
 * SQLite), que en UTF-8 es el orden por punto de código que pide el spec.
 */
export function d1Schema(
  tables: {
    notifications?: string;
    preferences?: string;
    quietHours?: string;
    deliveries?: string;
  } = {},
): string[] {
  const d = checkTable(tables.deliveries ?? DELIVERIES);
  const n = checkTable(tables.notifications ?? NOTIFICATIONS);
  const p = checkTable(tables.preferences ?? PREFERENCES);
  const q = checkTable(tables.quietHours ?? QUIET_HOURS);
  return [
    `CREATE TABLE IF NOT EXISTS ${n} (
  id            TEXT PRIMARY KEY,
  recipient_id  TEXT NOT NULL,
  type          TEXT NOT NULL,
  category      TEXT NOT NULL,
  title         TEXT NOT NULL,
  body          TEXT,
  action_url    TEXT,
  payload       TEXT NOT NULL,
  scope         TEXT,
  dedupe_key    TEXT,
  created_at_ms INTEGER NOT NULL,
  read_at_ms    INTEGER,
  expires_at_ms INTEGER,
  locale        TEXT
)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${n}_dedupe ON ${n} (recipient_id, dedupe_key) WHERE dedupe_key IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS ${n}_feed ON ${n} (recipient_id, created_at_ms DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS ${n}_exp ON ${n} (expires_at_ms, id) WHERE expires_at_ms IS NOT NULL`,
    // "Sin ámbito" y "ámbito de texto vacío" son cosas distintas, y un NULL no
    // entra en una clave primaria: `has_scope` los separa.
    `CREATE TABLE IF NOT EXISTS ${p} (
  recipient_id TEXT NOT NULL,
  has_scope    INTEGER NOT NULL,
  scope        TEXT NOT NULL,
  category     TEXT NOT NULL,
  channel      TEXT NOT NULL,
  enabled      INTEGER NOT NULL,
  PRIMARY KEY (recipient_id, has_scope, scope, category, channel)
) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS ${q} (
  recipient_id TEXT PRIMARY KEY,
  enabled      INTEGER NOT NULL,
  start_time   TEXT NOT NULL,
  end_time     TEXT NOT NULL,
  timezone     TEXT NOT NULL
) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS ${d} (
  notification_id     TEXT NOT NULL,
  channel             TEXT NOT NULL,
  recipient_id        TEXT NOT NULL,
  outcome             TEXT NOT NULL,
  attempts            INTEGER NOT NULL,
  last_attempt_at_ms  INTEGER NOT NULL,
  next_attempt_at_ms  INTEGER,
  provider_message_id TEXT,
  error               TEXT,
  claimed_until_ms    INTEGER,
  PRIMARY KEY (notification_id, channel)
) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS ${d}_due ON ${d} (next_attempt_at_ms) WHERE outcome = 'failed' AND next_attempt_at_ms IS NOT NULL`,
  ];
}

interface Row {
  id: string;
  recipient_id: string;
  type: string;
  category: string;
  title: string;
  body: string | null;
  action_url: string | null;
  payload: string;
  scope: string | null;
  dedupe_key: string | null;
  created_at_ms: number;
  read_at_ms: number | null;
  expires_at_ms: number | null;
  locale: string | null;
}

function fromRow(row: Row): Notification {
  return {
    id: row.id,
    recipientId: row.recipient_id,
    type: row.type,
    category: row.category,
    title: row.title,
    body: row.body,
    actionUrl: row.action_url,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    scope: row.scope,
    dedupeKey: row.dedupe_key,
    createdAt: new Date(row.created_at_ms),
    readAt: row.read_at_ms === null ? null : new Date(row.read_at_ms),
    expiresAt: row.expires_at_ms == null ? null : new Date(row.expires_at_ms),
    locale: row.locale ?? null,
  };
}

/**
 * `recipient_id = ?` y, con ámbito, también el filtro de ámbito del spec. Con
 * un instante, deja afuera lo vencido en ese instante.
 */
function visible(
  recipientId: string,
  scope: string | null,
  now?: Date | null,
): { where: string; params: unknown[] } {
  let where = 'recipient_id = ?';
  const params: unknown[] = [recipientId];
  if (scope !== null) {
    where += ' AND (scope IS NULL OR scope = ?)';
    params.push(scope);
  }
  if (now != null) {
    where += ' AND (expires_at_ms IS NULL OR expires_at_ms > ?)';
    params.push(toMs(now));
  }
  return { where, params };
}

/** Los avisos, sobre D1. */
export class D1Store implements NotificationStore {
  readonly #db: D1Like;
  readonly #table: string;

  constructor(db: D1Like, options: { table?: string } = {}) {
    this.#db = db;
    this.#table = checkTable(options.table ?? NOTIFICATIONS);
  }

  /**
   * Crea la tabla y los índices si no existen. A una tabla de una versión
   * anterior le agrega las columnas que le faltan.
   */
  async createSchema(): Promise<void> {
    const [table, ...indexes] = d1Schema({ notifications: this.#table }).slice(0, 4);
    await this.#db.prepare(table!).run();
    const columns = await this.#db.prepare(`SELECT name FROM pragma_table_info('${this.#table}')`).all<{
      name: string;
    }>();
    const have = new Set(columns.results.map((column) => column.name));
    for (const [column, kind] of [
      ['expires_at_ms', 'INTEGER'],
      ['locale', 'TEXT'],
    ] as const) {
      if (!have.has(column)) await this.#db.prepare(`ALTER TABLE ${this.#table} ADD COLUMN ${column} ${kind}`).run();
    }
    await this.#db.batch(indexes.map((sql) => this.#db.prepare(sql)));
  }

  async add(draft: Draft, options: { id: string; createdAt: Date; expiresAt?: Date | null }): Promise<AddResult> {
    const createdAtMs = toMs(options.createdAt);
    const expiresAtMs = options.expiresAt == null ? null : toMs(options.expiresAt);
    // Una sola sentencia: si el identificador o la clave ya existen, no
    // inserta. Así dos pedidos a la vez con la misma clave dejan un solo aviso.
    const inserted = await this.#db
      .prepare(`INSERT INTO ${this.#table} (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?) ON CONFLICT DO NOTHING`)
      .bind(
        options.id,
        draft.recipientId,
        draft.type,
        draft.category,
        draft.title,
        draft.body,
        draft.actionUrl,
        JSON.stringify(draft.payload),
        draft.scope,
        draft.dedupeKey,
        createdAtMs,
        expiresAtMs,
        draft.locale ?? null,
      )
      .run();
    if ((inserted.meta.changes ?? 0) > 0) {
      const notification: Notification = {
        ...draft,
        // Lo que se devuelve es lo que quedó guardado, no el objeto de quien llama.
        payload: JSON.parse(JSON.stringify(draft.payload)) as Record<string, unknown>,
        id: options.id,
        createdAt: new Date(createdAtMs),
        readAt: null,
        expiresAt: expiresAtMs === null ? null : new Date(expiresAtMs),
        locale: draft.locale ?? null,
      };
      return { notification, created: true };
    }
    // No insertó. La clave repetida se revisa antes que el identificador.
    if (draft.dedupeKey !== null) {
      const existing = await this.#db
        .prepare(`SELECT ${COLUMNS} FROM ${this.#table} WHERE recipient_id = ? AND dedupe_key = ?`)
        .bind(draft.recipientId, draft.dedupeKey)
        .all<Row>();
      const row = existing.results[0];
      if (row !== undefined) return { notification: fromRow(row), created: false };
    }
    throw new StoreError('duplicate_id');
  }

  async listFeed(query: FeedQuery): Promise<FeedPage> {
    const limit = checkLimit(query.limit);
    const { where, params } = visible(query.recipientId, query.scope ?? null, query.now);
    let filter = where;
    if (query.unreadOnly) filter += ' AND read_at_ms IS NULL';
    if ((query.category ?? null) !== null) {
      filter += ' AND category = ?';
      params.push(query.category);
    }
    const cursor = query.cursor ?? null;
    if (cursor !== null) {
      filter += ' AND (created_at_ms, id) < (?, ?)';
      params.push(toMs(cursor.createdAt), cursor.id);
    }
    // Uno de más, para saber si queda otra página sin contar.
    const found = await this.#db
      .prepare(`SELECT ${COLUMNS} FROM ${this.#table} WHERE ${filter} ORDER BY created_at_ms DESC, id DESC LIMIT ?`)
      .bind(...params, limit + 1)
      .all<Row>();
    const items = found.results.slice(0, limit).map(fromRow);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        last !== undefined && found.results.length > limit
          ? { createdAt: new Date(last.createdAt), id: last.id }
          : null,
    };
  }

  async countUnread(
    recipientId: string,
    options: { scope?: string | null; cap?: number | null; now?: Date | null } = {},
  ): Promise<number> {
    const cap = checkCap(options.cap);
    const { where, params } = visible(recipientId, options.scope ?? null, options.now);
    let inner = `SELECT 1 FROM ${this.#table} WHERE ${where} AND read_at_ms IS NULL`;
    if (cap !== null) {
      inner += ' LIMIT ?';
      params.push(cap);
    }
    const counted = await this.#db
      .prepare(`SELECT COUNT(*) AS total FROM (${inner})`)
      .bind(...params)
      .all<{ total: number }>();
    return counted.results[0]?.total ?? 0;
  }

  async markRead(id: string, recipientId: string, readAt: Date): Promise<boolean> {
    const updated = await this.#db
      .prepare(
        `UPDATE ${this.#table} SET read_at_ms = ? WHERE id = ? AND recipient_id = ? AND read_at_ms IS NULL
AND (expires_at_ms IS NULL OR expires_at_ms > ?)`,
      )
      .bind(toMs(readAt), id, recipientId, toMs(readAt))
      .run();
    return (updated.meta.changes ?? 0) > 0;
  }

  async markAllRead(
    recipientId: string,
    options: { before: Date; readAt: Date; scope?: string | null; category?: string | null },
  ): Promise<number> {
    const { where, params } = visible(recipientId, options.scope ?? null, options.readAt);
    let filter = `${where} AND read_at_ms IS NULL AND created_at_ms < ?`;
    params.push(toMs(options.before));
    if ((options.category ?? null) !== null) {
      filter += ' AND category = ?';
      params.push(options.category);
    }
    const updated = await this.#db
      .prepare(`UPDATE ${this.#table} SET read_at_ms = ? WHERE ${filter}`)
      .bind(toMs(options.readAt), ...params)
      .run();
    return updated.meta.changes ?? 0;
  }

  async get(id: string, recipientId: string): Promise<Notification | null> {
    const found = await this.#db
      .prepare(`SELECT ${COLUMNS} FROM ${this.#table} WHERE id = ? AND recipient_id = ?`)
      .bind(id, recipientId)
      .all<Row>();
    const row = found.results[0];
    return row === undefined ? null : fromRow(row);
  }

  async delete(id: string, recipientId: string): Promise<boolean> {
    const deleted = await this.#db
      .prepare(`DELETE FROM ${this.#table} WHERE id = ? AND recipient_id = ?`)
      .bind(id, recipientId)
      .run();
    return (deleted.meta.changes ?? 0) > 0;
  }

  async purge(options: { now: Date; limit: number }): Promise<number> {
    const limit = checkLimit(options.limit);
    const deleted = await this.#db
      .prepare(
        `DELETE FROM ${this.#table} WHERE id IN (
SELECT id FROM ${this.#table} WHERE expires_at_ms <= ? ORDER BY expires_at_ms, id LIMIT ?)`,
      )
      .bind(toMs(options.now), limit)
      .run();
    return deleted.meta.changes ?? 0;
  }
}

/** Las preferencias guardadas, sobre D1. */
export class D1PreferenceStore implements PreferenceStore {
  readonly #db: D1Like;
  readonly #table: string;

  constructor(db: D1Like, options: { table?: string } = {}) {
    this.#db = db;
    this.#table = checkTable(options.table ?? PREFERENCES);
  }

  /** Crea la tabla si no existe. */
  async createSchema(): Promise<void> {
    const sql = d1Schema({ preferences: this.#table })[4]!;
    await this.#db.batch([this.#db.prepare(sql)]);
  }

  async getOverrides(recipientId: string, options: { scope?: string | null } = {}): Promise<Overrides> {
    const scope = options.scope ?? null;
    const found = await this.#db
      .prepare(
        `SELECT category, channel, enabled FROM ${this.#table} WHERE recipient_id = ? AND has_scope = ? AND scope = ?`,
      )
      .bind(recipientId, scope === null ? 0 : 1, scope ?? '')
      .all<{ category: string; channel: string; enabled: number }>();
    // Sin prototipo, para que una categoría `__proto__` sea una clave más.
    const out: Record<string, Record<string, boolean>> = Object.create(null);
    for (const row of found.results) {
      const cells = (out[row.category] ??= Object.create(null) as Record<string, boolean>);
      cells[row.channel] = row.enabled !== 0;
    }
    return out;
  }

  async saveChanges(
    recipientId: string,
    changes: readonly Change[],
    options: { scope?: string | null } = {},
  ): Promise<void> {
    if (changes.length === 0) return;
    const scope = options.scope ?? null;
    const upsert = this.#db.prepare(
      `INSERT INTO ${this.#table} (recipient_id, has_scope, scope, category, channel, enabled) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (recipient_id, has_scope, scope, category, channel) DO UPDATE SET enabled = excluded.enabled`,
    );
    const remove = this.#db.prepare(
      `DELETE FROM ${this.#table} WHERE recipient_id = ? AND has_scope = ? AND scope = ? AND category = ? AND channel = ?`,
    );
    const key = [recipientId, scope === null ? 0 : 1, scope ?? ''] as const;
    // `batch` es una transacción: se guardan todos los cambios o ninguno. Las
    // sentencias corren en orden, así que si una celda se repite vale la última.
    await this.#db.batch(
      changes.map((change) =>
        change.enabled === null
          ? remove.bind(...key, change.category, change.channel)
          : upsert.bind(...key, change.category, change.channel, change.enabled ? 1 : 0),
      ),
    );
  }
}

/** Los horarios de no molestar, sobre D1. */
export class D1QuietHoursStore implements QuietHoursStore {
  readonly #db: D1Like;
  readonly #table: string;

  constructor(db: D1Like, options: { table?: string } = {}) {
    this.#db = db;
    this.#table = checkTable(options.table ?? QUIET_HOURS);
  }

  /** Crea la tabla si no existe. */
  async createSchema(): Promise<void> {
    const sql = d1Schema({ quietHours: this.#table })[5]!;
    await this.#db.batch([this.#db.prepare(sql)]);
  }

  async getQuietHours(recipientId: string): Promise<QuietHours | null> {
    const found = await this.#db
      .prepare(`SELECT enabled, start_time, end_time, timezone FROM ${this.#table} WHERE recipient_id = ?`)
      .bind(recipientId)
      .all<{
        enabled: number;
        start_time: string;
        end_time: string;
        timezone: string;
      }>();
    const row = found.results[0];
    if (row === undefined) return null;
    return {
      enabled: row.enabled !== 0,
      start: row.start_time,
      end: row.end_time,
      timezone: row.timezone,
    };
  }

  async setQuietHours(recipientId: string, quietHours: QuietHours): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO ${this.#table} (recipient_id, enabled, start_time, end_time, timezone) VALUES (?, ?, ?, ?, ?)
ON CONFLICT (recipient_id) DO UPDATE SET enabled = excluded.enabled, start_time = excluded.start_time, end_time = excluded.end_time, timezone = excluded.timezone`,
      )
      .bind(recipientId, quietHours.enabled ? 1 : 0, quietHours.start, quietHours.end, quietHours.timezone)
      .run();
  }
}

const ENTRY_COLUMNS =
  'notification_id, recipient_id, channel, outcome, attempts, last_attempt_at_ms, next_attempt_at_ms, provider_message_id, error';

interface EntryRow {
  notification_id: string;
  recipient_id: string;
  channel: string;
  outcome: string;
  attempts: number;
  last_attempt_at_ms: number;
  next_attempt_at_ms: number | null;
  provider_message_id: string | null;
  error: string | null;
}

function fromEntryRow(row: EntryRow): DeliveryEntry {
  return {
    notificationId: row.notification_id,
    recipientId: row.recipient_id,
    channel: row.channel,
    outcome: row.outcome as DeliveryOutcome,
    attempts: row.attempts,
    lastAttemptAt: new Date(row.last_attempt_at_ms),
    nextAttemptAt: row.next_attempt_at_ms === null ? null : new Date(row.next_attempt_at_ms),
    providerMessageId: row.provider_message_id,
    error: row.error,
  };
}

/** El orden de `due`: por próximo intento, después aviso y canal, por punto de código. */
function byDue(a: DeliveryEntry, b: DeliveryEntry): number {
  return (
    a.nextAttemptAt!.getTime() - b.nextAttemptAt!.getTime() ||
    byCodePoint(a.notificationId, b.notificationId) ||
    byCodePoint(a.channel, b.channel)
  );
}

/** El registro de entregas, sobre D1. */
export class D1DeliveryLog implements DeliveryLogStore {
  readonly #db: D1Like;
  readonly #table: string;

  constructor(db: D1Like, options: { table?: string } = {}) {
    this.#db = db;
    this.#table = checkTable(options.table ?? DELIVERIES);
  }

  /** Crea la tabla y el índice si no existen. */
  async createSchema(): Promise<void> {
    const statements = d1Schema({ deliveries: this.#table }).slice(6, 8);
    await this.#db.batch(statements.map((sql) => this.#db.prepare(sql)));
  }

  async save(entry: DeliveryEntry): Promise<void> {
    // Reemplazar la fila entera también borra el reclamo.
    await this.#db
      .prepare(
        `INSERT OR REPLACE INTO ${this.#table} (${ENTRY_COLUMNS}, claimed_until_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .bind(
        entry.notificationId,
        entry.recipientId,
        entry.channel,
        entry.outcome,
        entry.attempts,
        toMs(entry.lastAttemptAt),
        entry.nextAttemptAt === null ? null : toMs(entry.nextAttemptAt),
        entry.providerMessageId,
        entry.error,
      )
      .run();
  }

  async list(notificationId: string): Promise<DeliveryEntry[]> {
    const found = await this.#db
      .prepare(`SELECT ${ENTRY_COLUMNS} FROM ${this.#table} WHERE notification_id = ? ORDER BY channel`)
      .bind(notificationId)
      .all<EntryRow>();
    return found.results.map(fromEntryRow);
  }

  async due(options: { now: Date; limit: number; claimUntil: Date }): Promise<DeliveryEntry[]> {
    const limit = checkLimit(options.limit);
    const at = toMs(options.now);
    // Una sola sentencia: elige y reclama, así dos procesos no reciben la misma.
    const found = await this.#db
      .prepare(
        `UPDATE ${this.#table} SET claimed_until_ms = ? WHERE (notification_id, channel) IN (
SELECT notification_id, channel FROM ${this.#table}
WHERE outcome = 'failed' AND next_attempt_at_ms IS NOT NULL AND next_attempt_at_ms <= ?
AND (claimed_until_ms IS NULL OR claimed_until_ms <= ?)
ORDER BY next_attempt_at_ms, notification_id, channel LIMIT ?) RETURNING ${ENTRY_COLUMNS}`,
      )
      .bind(toMs(options.claimUntil), at, at, limit)
      .all<EntryRow>();
    // RETURNING no garantiza un orden.
    return found.results.map(fromEntryRow).sort(byDue);
  }
}
