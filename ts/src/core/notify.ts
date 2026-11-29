/** El recorrido completo: armar el aviso, guardarlo y entregarlo. */
import type {
  DeliveryChannel,
  DeliveryEntry,
  DeliveryLogStore,
  DeliveryResult,
  InboxSignal,
  NotificationStore,
  PreferenceStore,
  QuietHoursStore,
} from '../ports.js';
import { buildNotification, renderForChannel } from './catalog.js';
import { resolveChannels } from './channels.js';
import { checkLimit, isExpired, type AddResult, type Notification } from './inbox.js';
import { isQuiet, localMinute } from './quiet.js';
import { EventRejectedError, INBOX, type Catalog, type Draft, type Policy } from './types.js';

const ID = /^[a-z][a-z0-9_-]{0,63}$/;
const OUTCOMES = new Set(['sent', 'expired', 'failed', 'skipped']);

/** Los canales configurados no cumplen el spec. Se detecta al armar el `Notifier`. */
export class InvalidChannelsError extends Error {
  override readonly name = 'InvalidChannelsError';
}

export interface NotifyResult {
  readonly notification: Notification;
  /** `false` cuando la clave ya existía: no se guardó nada nuevo ni se entregó. */
  readonly created: boolean;
  /**
   * Las copias de un aviso de grupo, una por miembro y en su orden. `created`
   * es `false` cuando el miembro ya tenía un aviso con esa clave.
   */
  readonly copies: readonly AddResult[];
  /**
   * Qué pasó en cada canal por el que el aviso iba a salir, en orden. Incluye
   * los que no se intentaron por no molestar (`silenced`).
   */
  readonly deliveries: ReadonlyMap<string, DeliveryResult>;
  /** `true` cuando se le pasó el aviso a `dispatch` en lugar de entregarlo. */
  readonly dispatched: boolean;
}

/** Lo que pasó con un reintento de `Notifier.retryDue`. */
export interface RetryResult {
  readonly notificationId: string;
  readonly channel: string;
  readonly result: DeliveryResult;
  /**
   * `false` cuando el canal no se llamó: el aviso ya no estaba, el canal ya no
   * correspondía o la persona estaba en no molestar.
   */
  readonly attempted: boolean;
}

/** Un miembro de un grupo: a quién le queda la copia y con qué `id`. */
export interface Member {
  readonly recipient_id: string;
  readonly id: string;
}

export interface NotifierOptions {
  readonly policy: Policy;
  readonly catalog: Catalog;
  readonly store: NotificationStore;
  readonly preferences: PreferenceStore;
  readonly channels?: Iterable<DeliveryChannel>;
  /**
   * Qué canales tiene cada destinatario: los que activó y para los que hay a
   * dónde mandar. Sin función, todos los configurados. Un canal que devuelve
   * pero no está configurado no cuenta.
   */
  readonly available?: (
    recipientId: string,
    scope: string | null,
  ) => Iterable<string> | Promise<Iterable<string>>;
  /** Los horarios de no molestar. Sin almacén, nadie está en silencio. */
  readonly quietHours?: QuietHoursStore;
  /**
   * De una zona horaria y un instante al minuto local, o `null` si la zona no
   * se conoce. Por omisión, `localMinute`, que usa `Intl`.
   */
  readonly localMinute?: (timezone: string, moment: Date) => number | null;
  /** Por omisión, `crypto.randomUUID()`. */
  readonly newId?: () => string;
  /** Por omisión, `new Date()`. */
  readonly clock?: () => Date;
  /** El registro de entregas. Sin registro no se anota nada. */
  readonly deliveryLog?: DeliveryLogStore;
  /**
   * Las esperas entre intentos, en milisegundos. Sin esperas, lo que falla no
   * se reintenta. Hace falta `deliveryLog`.
   */
  readonly retryDelaysMs?: readonly number[];
  /**
   * Con despacho, `notify` guarda el aviso y se lo pasa, en lugar de
   * entregarlo: la entrega la hace después quien integra, con `deliver`.
   */
  readonly dispatch?: (notification: Notification) => unknown;
  /**
   * Los idiomas de cada destinatario, en orden de preferencia. Sin función,
   * ninguno: vale el idioma por defecto de cada tipo.
   */
  readonly locales?: (recipientId: string, scope: string | null) => readonly string[] | Promise<readonly string[]>;
  /** Con señal, cada aviso nuevo le avisa a quien escucha esa bandeja. */
  readonly signal?: InboxSignal;
}

/**
 * Junta la política, el catálogo, los almacenes y los canales de una instalación.
 *
 * Es lo único que hace falta para avisar: `await notifier.notify(evento)`.
 */
export class Notifier {
  readonly #options: NotifierOptions;
  readonly #channels: Map<string, DeliveryChannel>;

  readonly #delays: readonly number[];

  constructor(options: NotifierOptions) {
    this.#options = options;
    this.#channels = checkChannels(options.channels ?? []);
    const delays = [...(options.retryDelaysMs ?? [])];
    if (delays.some((d) => !Number.isSafeInteger(d) || d < 1)) {
      throw new TypeError('cada espera tiene que ser un entero de milisegundos mayor que cero');
    }
    if (delays.length > 0 && options.deliveryLog === undefined) {
      throw new TypeError('para reintentar hace falta un registro de entregas (`deliveryLog`)');
    }
    this.#delays = delays;
  }

  /**
   * Arma el aviso del evento, lo guarda y lo entrega.
   *
   * Rechaza con `EventRejectedError` si el evento no se puede convertir en un
   * aviso (y entonces no se guardó nada) y con `StoreError` si el almacén lo
   * rechaza. Una entrega que falla nunca rechaza: queda anotada en `deliveries`.
   */
  async notify(
    event: Readonly<Record<string, unknown>>,
    options: { id?: string; createdAt?: Date; members?: readonly Member[] } = {},
  ): Promise<NotifyResult> {
    const { catalog, store } = this.#options;
    const draft = buildNotification(catalog, event, await this.#localesOf(event));
    const members = checkMembers(options.members, catalog[draft.type]!.audience === 'group');
    // Cada copia se arma en el idioma de su miembro, antes de guardar nada.
    const drafts: Draft[] = [];
    for (const member of members) {
      drafts.push(
        buildNotification(
          catalog,
          { ...event, recipient_id: member.recipient_id },
          await this.#localesFor(member.recipient_id, draft.scope),
        ),
      );
    }
    const createdAt = options.createdAt ?? (this.#options.clock ?? (() => new Date()))();
    const ttl = catalog[draft.type]!.ttlSeconds;
    const expiresAt = ttl === null ? null : new Date(createdAt.getTime() + ttl * 1000);
    const added = await store.add(draft, {
      id: options.id ?? (this.#options.newId ?? (() => crypto.randomUUID()))(),
      createdAt,
      expiresAt,
    });
    // El aviso ya existía: no se copia ni se vuelve a entregar. Reintentar una
    // entrega fallida es decisión de quien llama (con `deliver`).
    if (!added.created) {
      return { notification: added.notification, created: false, copies: [], deliveries: new Map(), dispatched: false };
    }
    // Las copias van a la bandeja de cada miembro y no se entregan: el aviso
    // sale una sola vez, por los canales del grupo.
    const copies: AddResult[] = [];
    for (const [index, member] of members.entries()) {
      copies.push(await store.add(drafts[index]!, { id: member.id, createdAt, expiresAt }));
    }
    const signal = this.#options.signal;
    if (signal !== undefined) {
      await signal.publish(added.notification.recipientId);
      for (const copy of copies) if (copy.created) await signal.publish(copy.notification.recipientId);
    }

    if (this.#options.dispatch !== undefined) {
      await this.#options.dispatch(added.notification);
      return { notification: added.notification, created: true, copies, deliveries: new Map(), dispatched: true };
    }
    const deliveries = await this.#deliver(added.notification, added.notification.createdAt);
    return { notification: added.notification, created: true, copies, deliveries, dispatched: false };
  }

  /**
   * Entrega un aviso que ya está guardado, sin guardar nada: para avisos que
   * guardó otro (un trigger de la base, otro servicio) o para reintentar una
   * entrega que falló. No mira la `dedupe_key` ni hace copias, y usa las
   * preferencias, la disponibilidad y el horario de no molestar de ahora.
   *
   * Rechaza con `EventRejectedError` (`invalid_field`, `category`) si la
   * política no tiene la categoría del aviso. Una entrega que falla nunca
   * rechaza: queda anotada en el resultado.
   */
  async deliver(notification: Notification): Promise<ReadonlyMap<string, DeliveryResult>> {
    if (!Object.hasOwn(this.#options.policy, notification.category)) {
      throw new EventRejectedError('invalid_field', 'category');
    }
    return this.#deliver(notification, (this.#options.clock ?? (() => new Date()))());
  }

  /**
   * Reintenta las entregas del registro que tocan en `now`, como mucho `limit`.
   * Cada una se reclama por `leaseMs` milisegundos, así dos procesos no
   * reintentan lo mismo. Se entrega sólo por el canal que falló, con las
   * preferencias, la disponibilidad y el horario de ahora. Quién la llama y
   * cada cuánto es de quien integra.
   */
  async retryDue(options: { now: Date; limit: number; leaseMs: number }): Promise<RetryResult[]> {
    const log = this.#options.deliveryLog;
    if (log === undefined) throw new TypeError('para reintentar hace falta un registro de entregas (`deliveryLog`)');
    const limit = checkLimit(options.limit);
    if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1) {
      throw new TypeError('`leaseMs` tiene que ser un entero mayor que cero');
    }
    const { now } = options;
    const due = await log.due({ now, limit, claimUntil: new Date(now.getTime() + options.leaseMs) });
    const results: RetryResult[] = [];
    for (const entry of due) {
      const notification = await this.#options.store.get(entry.notificationId, entry.recipientId);
      let result: DeliveryResult = { outcome: 'skipped' };
      let attempted = false;
      if (
        notification !== null &&
        !isExpired(notification, now) &&
        Object.hasOwn(this.#options.policy, notification.category) &&
        (await this.#targets(notification)).includes(entry.channel)
      ) {
        const silent = await this.#isQuiet(notification.recipientId, now);
        [result, attempted] = await this.#one(notification, entry.channel, silent);
      }
      await log.save(nextEntry(entry, result, attempted, now, this.#delays));
      results.push({ notificationId: entry.notificationId, channel: entry.channel, result, attempted });
    }
    return results;
  }

  /** Los canales por los que sale el aviso ahora, ordenados por punto de código. */
  async #targets(notification: Notification): Promise<string[]> {
    const overrides = await this.#options.preferences.getOverrides(notification.recipientId, {
      scope: notification.scope,
    });
    return resolveChannels(this.#options.policy, notification.category, overrides, await this.#usable(notification));
  }

  /** Entrega por un canal que corresponde. Devuelve el resultado y si se llamó al canal. */
  async #one(notification: Notification, channelId: string, silent: boolean): Promise<[DeliveryResult, boolean]> {
    if (silent && !this.#options.policy[notification.category]![channelId]!.urgent) {
      return [{ outcome: 'silenced' }, false];
    }
    const text = renderForChannel(this.#options.catalog, notification, channelId);
    const sent =
      text.title === notification.title && text.body === notification.body ? notification : { ...notification, ...text };
    return [await deliver(this.#channels.get(channelId)!, sent), true];
  }

  async #localesOf(event: Readonly<Record<string, unknown>>): Promise<readonly string[]> {
    const recipientId = event['recipient_id'];
    const scope = event['scope'];
    // Un destinatario que no es texto lo rechaza `buildNotification`.
    if (typeof recipientId !== 'string') return [];
    return this.#localesFor(recipientId, typeof scope === 'string' ? scope : null);
  }

  async #localesFor(recipientId: string, scope: string | null): Promise<readonly string[]> {
    const locales = this.#options.locales;
    return locales === undefined ? [] : [...(await locales(recipientId, scope))];
  }

  /** Los pasos 6 a 9 del recorrido. `moment` es el instante para el horario de no molestar. */
  async #deliver(notification: Notification, moment: Date): Promise<Map<string, DeliveryResult>> {
    const log = this.#options.deliveryLog;
    const deliveries = new Map<string, DeliveryResult>();
    const targets = await this.#targets(notification);
    const silent = targets.length > 0 && (await this.#isQuiet(notification.recipientId, moment));
    const before = new Map<string, DeliveryEntry>();
    if (log !== undefined && targets.length > 0) {
      for (const entry of await log.list(notification.id)) before.set(entry.channel, entry);
    }
    for (const channelId of targets) {
      const [result, attempted] = await this.#one(notification, channelId, silent);
      deliveries.set(channelId, result);
      if (log !== undefined) {
        const previous: DeliveryEntry = before.get(channelId) ?? {
          notificationId: notification.id,
          recipientId: notification.recipientId,
          channel: channelId,
          outcome: 'skipped',
          attempts: 0,
          lastAttemptAt: moment,
          nextAttemptAt: null,
          providerMessageId: null,
          error: null,
        };
        await log.save(nextEntry(previous, result, attempted, moment, this.#delays));
      }
    }
    return deliveries;
  }

  /** Los canales configurados que están disponibles para el destinatario del aviso. */
  async #usable(notification: Notification): Promise<string[]> {
    const available = this.#options.available;
    if (available === undefined) return [...this.#channels.keys()];
    const theirs = new Set(await available(notification.recipientId, notification.scope));
    return [...this.#channels.keys()].filter((id) => theirs.has(id));
  }

  /** Si el destinatario está en su horario de no molestar en ese instante. */
  async #isQuiet(recipientId: string, moment: Date): Promise<boolean> {
    const store = this.#options.quietHours;
    if (store === undefined) return false;
    const quietHours = await store.getQuietHours(recipientId);
    if (quietHours === null || !quietHours.enabled) return false;
    const minute = (this.#options.localMinute ?? localMinute)(quietHours.timezone, moment);
    // Zona desconocida: ante la duda, se entrega.
    return minute !== null && isQuiet(quietHours, minute);
  }
}

/** Los miembros de un `notify`, o `EventRejectedError` con `members` de detalle. */
function checkMembers(members: unknown, group: boolean): Member[] {
  if (members === undefined || members === null) return [];
  const reject = () => new EventRejectedError('invalid_field', 'members');
  if (!Array.isArray(members)) throw reject();
  if (members.length > 0 && !group) throw reject();
  const recipients = new Set<string>();
  const ids = new Set<string>();
  for (const member of members as unknown[]) {
    if (typeof member !== 'object' || member === null || Array.isArray(member)) throw reject();
    const keys = Object.keys(member);
    const { recipient_id: recipientId, id } = member as Record<string, unknown>;
    if (keys.length !== 2 || !Object.hasOwn(member, 'recipient_id') || !Object.hasOwn(member, 'id')) throw reject();
    if (typeof recipientId !== 'string' || recipientId === '' || typeof id !== 'string' || id === '') throw reject();
    recipients.add(recipientId);
    ids.add(id);
  }
  if (recipients.size !== members.length || ids.size !== members.length) throw reject();
  return members as Member[];
}

function checkChannels(channels: Iterable<DeliveryChannel>): Map<string, DeliveryChannel> {
  const byId = new Map<string, DeliveryChannel>();
  for (const channel of channels) {
    const id: unknown = channel.id;
    if (typeof id !== 'string' || !ID.test(id)) {
      throw new InvalidChannelsError(`canal ${JSON.stringify(id)}: no es un identificador`);
    }
    if (id === INBOX) {
      throw new InvalidChannelsError(`\`${INBOX}\` es la bandeja, no un canal de entrega`);
    }
    if (byId.has(id)) throw new InvalidChannelsError(`canal \`${id}\` repetido`);
    byId.set(id, channel);
  }
  return byId;
}

/** La entrada que queda después de un resultado, con su próximo intento. */
function nextEntry(
  before: DeliveryEntry,
  result: DeliveryResult,
  attempted: boolean,
  at: Date,
  delays: readonly number[],
): DeliveryEntry {
  const attempts = before.attempts + (attempted ? 1 : 0);
  const retry = result.outcome === 'failed' && attempts >= 1 && attempts <= delays.length;
  return {
    notificationId: before.notificationId,
    recipientId: before.recipientId,
    channel: before.channel,
    outcome: result.outcome,
    attempts,
    lastAttemptAt: new Date(at),
    nextAttemptAt: retry ? new Date(at.getTime() + delays[attempts - 1]!) : null,
    providerMessageId: result.providerMessageId ?? null,
    error: result.error ?? null,
  };
}

/** Un canal no debería lanzar, pero si lanza no puede cortar a los demás. */
async function deliver(channel: DeliveryChannel, notification: Notification): Promise<DeliveryResult> {
  let result: unknown;
  try {
    result = await channel.send(notification);
  } catch (error) {
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { outcome: 'failed', error: text };
  }
  if (typeof result !== 'object' || result === null || !OUTCOMES.has((result as DeliveryResult).outcome)) {
    return { outcome: 'failed', error: 'el canal no devolvió un resultado válido' };
  }
  return result as DeliveryResult;
}
