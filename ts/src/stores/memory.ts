/** Un almacén en memoria. Sirve para tests y para probar campanita sin base. */
import {
  byCodePoint,
  checkCap,
  checkLimit,
  isExpired,
  StoreError,
  toMs,
  type AddResult,
  type FeedPage,
  type FeedQuery,
  type Notification,
} from '../core/inbox.js';
import type { QuietHours } from '../core/quiet.js';
import type { Change, Draft, Overrides } from '../core/types.js';
import type { DeliveryEntry, DeliveryLogStore, NotificationStore, PreferenceStore, QuietHoursStore } from '../ports.js';

/** Todo vive en el proceso y se pierde al terminar. */
export class MemoryStore implements NotificationStore {
  readonly #byId = new Map<string, Notification>();
  /** Persona → clave → identificador. Dos niveles: ningún separador puede chocar. */
  readonly #byKey = new Map<string, Map<string, string>>();

  async add(draft: Draft, options: { id: string; createdAt: Date; expiresAt?: Date | null }): Promise<AddResult> {
    const keys = this.#byKey.get(draft.recipientId);
    if (draft.dedupeKey !== null) {
      const existing = keys?.get(draft.dedupeKey);
      if (existing !== undefined) {
        return { notification: copy(this.#byId.get(existing)!), created: false };
      }
    }
    if (this.#byId.has(options.id)) throw new StoreError('duplicate_id');

    const stored: Notification = {
      ...draft,
      // Una copia profunda: lo guardado no cambia si quien llama toca su payload.
      payload: structuredClone(draft.payload),
      id: options.id,
      createdAt: new Date(toMs(options.createdAt)),
      readAt: null,
      expiresAt: options.expiresAt == null ? null : new Date(toMs(options.expiresAt)),
      locale: draft.locale ?? null,
    };
    this.#byId.set(stored.id, stored);
    if (draft.dedupeKey !== null) {
      if (keys === undefined) this.#byKey.set(draft.recipientId, new Map([[draft.dedupeKey, stored.id]]));
      else keys.set(draft.dedupeKey, stored.id);
    }
    return { notification: copy(stored), created: true };
  }

  async listFeed(query: FeedQuery): Promise<FeedPage> {
    const limit = checkLimit(query.limit);
    const category = query.category ?? null;
    let rows = this.#visible(query.recipientId, query.scope ?? null, query.now).filter(
      (item) => (!query.unreadOnly || item.readAt === null) && (category === null || item.category === category),
    );
    rows.sort((a, b) => -compare(a, b));
    const cursor = query.cursor ?? null;
    if (cursor !== null) {
      const edge = { createdAt: new Date(toMs(cursor.createdAt)), id: cursor.id };
      rows = rows.filter((item) => compare(item, edge) < 0);
    }
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(copy),
      nextCursor:
        last !== undefined && rows.length > limit ? { createdAt: new Date(last.createdAt), id: last.id } : null,
    };
  }

  async countUnread(
    recipientId: string,
    options: { scope?: string | null; cap?: number | null; now?: Date | null } = {},
  ): Promise<number> {
    const cap = checkCap(options.cap);
    const total = this.#visible(recipientId, options.scope ?? null, options.now).filter(
      (item) => item.readAt === null,
    ).length;
    return cap === null ? total : Math.min(total, cap);
  }

  async markRead(id: string, recipientId: string, readAt: Date): Promise<boolean> {
    const item = this.#byId.get(id);
    if (item === undefined || item.recipientId !== recipientId || item.readAt !== null) return false;
    if (isExpired(item, readAt)) return false;
    this.#byId.set(id, { ...item, readAt: new Date(toMs(readAt)) });
    return true;
  }

  async markAllRead(
    recipientId: string,
    options: { before: Date; readAt: Date; scope?: string | null; category?: string | null },
  ): Promise<number> {
    const cut = toMs(options.before);
    const at = toMs(options.readAt);
    const category = options.category ?? null;
    let changed = 0;
    for (const item of this.#visible(recipientId, options.scope ?? null, options.readAt)) {
      if (item.readAt !== null || item.createdAt.getTime() >= cut) continue;
      if (category !== null && item.category !== category) continue;
      this.#byId.set(item.id, { ...item, readAt: new Date(at) });
      changed += 1;
    }
    return changed;
  }

  async get(id: string, recipientId: string): Promise<Notification | null> {
    const item = this.#byId.get(id);
    return item === undefined || item.recipientId !== recipientId ? null : copy(item);
  }

  async delete(id: string, recipientId: string): Promise<boolean> {
    const item = this.#byId.get(id);
    if (item === undefined || item.recipientId !== recipientId) return false;
    this.#forget(item);
    return true;
  }

  async purge(options: { now: Date; limit: number }): Promise<number> {
    const limit = checkLimit(options.limit);
    const due = [...this.#byId.values()]
      .filter((item) => isExpired(item, options.now))
      .sort((a, b) => a.expiresAt!.getTime() - b.expiresAt!.getTime() || byCodePoint(a.id, b.id))
      .slice(0, limit);
    for (const item of due) this.#forget(item);
    return due.length;
  }

  #forget(item: Notification): void {
    this.#byId.delete(item.id);
    if (item.dedupeKey !== null) this.#byKey.get(item.recipientId)?.delete(item.dedupeKey);
  }

  #visible(recipientId: string, scope: string | null, now?: Date | null): Notification[] {
    return [...this.#byId.values()].filter(
      (item) =>
        item.recipientId === recipientId &&
        (scope === null || item.scope === null || item.scope === scope) &&
        !isExpired(item, now),
    );
  }
}

function compare(a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || byCodePoint(a.id, b.id);
}

/** Lo que sale del almacén es una copia: tocarlo no cambia lo guardado. */
function copy(item: Notification): Notification {
  return {
    ...item,
    payload: structuredClone(item.payload),
    createdAt: new Date(item.createdAt),
    readAt: item.readAt === null ? null : new Date(item.readAt),
    expiresAt: item.expiresAt == null ? null : new Date(item.expiresAt),
  };
}

/** Las preferencias guardadas, en el proceso. */
export class MemoryPreferenceStore implements PreferenceStore {
  /**
   * Persona → ámbito → categoría → canal. Son `Map` y no objetos: una persona o
   * una categoría llamada `__proto__` es un dato como cualquier otro, y ningún
   * separador puede hacer chocar dos claves.
   */
  readonly #cells = new Map<string, Map<string | null, Map<string, Map<string, boolean>>>>();

  async getOverrides(recipientId: string, options: { scope?: string | null } = {}): Promise<Overrides> {
    const mine = this.#cells.get(recipientId)?.get(options.scope ?? null);
    // Sin prototipo, para que una categoría `__proto__` sea una clave más.
    const out: Record<string, Record<string, boolean>> = Object.create(null);
    for (const [category, channels] of mine ?? []) {
      const row: Record<string, boolean> = Object.create(null);
      for (const [channel, enabled] of channels) row[channel] = enabled;
      out[category] = row;
    }
    return out;
  }

  async saveChanges(
    recipientId: string,
    changes: readonly Change[],
    options: { scope?: string | null } = {},
  ): Promise<void> {
    if (changes.length === 0) return;
    const scopes = getOrCreate(this.#cells, recipientId);
    const categories = getOrCreate(scopes, options.scope ?? null);
    for (const change of changes) {
      if (change.enabled === null) {
        const cells = categories.get(change.category);
        cells?.delete(change.channel);
        if (cells?.size === 0) categories.delete(change.category);
      } else {
        getOrCreate(categories, change.category).set(change.channel, change.enabled);
      }
    }
  }
}

/** Los horarios de no molestar, en el proceso. */
export class MemoryQuietHoursStore implements QuietHoursStore {
  readonly #byRecipient = new Map<string, QuietHours>();

  async getQuietHours(recipientId: string): Promise<QuietHours | null> {
    return this.#byRecipient.get(recipientId) ?? null;
  }

  async setQuietHours(recipientId: string, quietHours: QuietHours): Promise<void> {
    this.#byRecipient.set(recipientId, { ...quietHours });
  }
}

function getOrCreate<K, IK, IV>(map: Map<K, Map<IK, IV>>, key: K): Map<IK, IV> {
  let inner = map.get(key);
  if (inner === undefined) {
    inner = new Map();
    map.set(key, inner);
  }
  return inner;
}

/** El registro de entregas, en el proceso. */
export class MemoryDeliveryLog implements DeliveryLogStore {
  /** Aviso → canal → entrada. Dos niveles: ningún separador puede chocar. */
  readonly #entries = new Map<string, Map<string, DeliveryEntry>>();
  readonly #claims = new Map<string, Map<string, number>>();

  async save(entry: DeliveryEntry): Promise<void> {
    getOrCreate(this.#entries, entry.notificationId).set(entry.channel, copyEntry(entry));
    this.#claims.get(entry.notificationId)?.delete(entry.channel);
  }

  async list(notificationId: string): Promise<DeliveryEntry[]> {
    const mine = this.#entries.get(notificationId);
    if (mine === undefined) return [];
    return [...mine.values()].sort((a, b) => byCodePoint(a.channel, b.channel)).map(copyEntry);
  }

  async due(options: { now: Date; limit: number; claimUntil: Date }): Promise<DeliveryEntry[]> {
    const limit = checkLimit(options.limit);
    const at = toMs(options.now);
    const found: DeliveryEntry[] = [];
    for (const [notificationId, byChannel] of this.#entries) {
      for (const entry of byChannel.values()) {
        const claimed = this.#claims.get(notificationId)?.get(entry.channel);
        if (
          entry.outcome === 'failed' &&
          entry.nextAttemptAt !== null &&
          entry.nextAttemptAt.getTime() <= at &&
          (claimed === undefined || claimed <= at)
        ) {
          found.push(entry);
        }
      }
    }
    found.sort(
      (a, b) =>
        a.nextAttemptAt!.getTime() - b.nextAttemptAt!.getTime() ||
        byCodePoint(a.notificationId, b.notificationId) ||
        byCodePoint(a.channel, b.channel),
    );
    const picked = found.slice(0, limit);
    const until = toMs(options.claimUntil);
    for (const entry of picked) getOrCreate(this.#claims, entry.notificationId).set(entry.channel, until);
    return picked.map(copyEntry);
  }
}

function copyEntry(entry: DeliveryEntry): DeliveryEntry {
  return {
    ...entry,
    lastAttemptAt: new Date(toMs(entry.lastAttemptAt)),
    nextAttemptAt: entry.nextAttemptAt === null ? null : new Date(toMs(entry.nextAttemptAt)),
  };
}
