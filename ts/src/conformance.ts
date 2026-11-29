/**
 * Corre las secuencias del spec contra un almacén.
 *
 * Es lo que usa este paquete para probar sus adaptadores, y lo que puede usar
 * quien escriba el suyo:
 *
 *     const vector = JSON.parse(readFileSync('spec/vectors/bandeja/basico.json', 'utf8'));
 *     await runStoreVector(vector, () => new MiAlmacen(...));
 *
 * `runPreferenceVector` hace lo mismo con `spec/vectors/preferencias-guardadas/`,
 * `runQuietHoursVector` con `spec/vectors/silencio-guardado/`,
 * `runDeliveryLogVector` con `spec/vectors/registro/` y `runSignalVector` con
 * `spec/vectors/senal/`.
 *
 * Cada vector necesita un almacén vacío.
 */
import { StoreError, type Notification } from './core/inbox.js';
import { parsePolicy } from './core/policy.js';
import type { Change, Draft, Policy } from './core/types.js';
import { parseQuietHours, type QuietHours } from './core/quiet.js';
import { MemorySignal } from './signals.js';
import type {
  DeliveryEntry,
  DeliveryLogStore,
  DeliveryOutcome,
  InboxSignal,
  NotificationStore,
  PreferenceStore,
  QuietHoursStore,
} from './ports.js';

type Wire = Record<string, unknown>;

/** El aviso con los nombres y las fechas que usan los vectores. */
export function notificationToWire(item: Notification): Wire {
  return {
    id: item.id,
    recipient_id: item.recipientId,
    type: item.type,
    category: item.category,
    title: item.title,
    body: item.body,
    action_url: item.actionUrl,
    payload: item.payload,
    scope: item.scope,
    dedupe_key: item.dedupeKey,
    locale: item.locale ?? null,
    created_at_ms: item.createdAt.getTime(),
    expires_at_ms: item.expiresAt == null ? null : item.expiresAt.getTime(),
    read_at_ms: item.readAt === null ? null : item.readAt.getTime(),
  };
}

function draftFromWire(wire: Wire): Draft {
  return {
    recipientId: wire['recipient_id'] as string,
    type: wire['type'] as string,
    category: wire['category'] as string,
    title: wire['title'] as string,
    body: wire['body'] as string | null,
    actionUrl: wire['action_url'] as string | null,
    payload: wire['payload'] as Record<string, unknown>,
    scope: wire['scope'] as string | null,
    dedupeKey: wire['dedupe_key'] as string | null,
    locale: (wire['locale'] ?? null) as string | null,
  };
}

/**
 * Corre un vector de tipo `bandeja`. Lanza un `Error` en el primer paso que no
 * coincide, diciendo cuál.
 */
export async function runStoreVector(
  vector: { readonly id: string; readonly kind: string; readonly steps: readonly Wire[] },
  makeStore: () => NotificationStore | Promise<NotificationStore>,
): Promise<void> {
  if (vector.kind !== 'bandeja') {
    throw new TypeError('runStoreVector sólo corre vectores de tipo `bandeja`');
  }
  const store = await makeStore();
  for (const [index, step] of vector.steps.entries()) {
    let got: unknown;
    try {
      got = await run(store, step);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      got = { error: error.reason };
    }
    if (!sameJson(got, step['expect'])) {
      throw new Error(
        `${vector.id} paso ${index} (${String(step['note'])}), operación \`${String(step['op'])}\`:\n` +
          `  se esperaba: ${JSON.stringify(step['expect'])}\n` +
          `  se obtuvo:   ${JSON.stringify(got)}`,
      );
    }
  }
}

/**
 * Corre un vector de tipo `preferencias-guardadas`. Lanza un `Error` en el
 * primer paso que no coincide, diciendo cuál.
 */
export async function runPreferenceVector(
  vector: { readonly id: string; readonly kind: string; readonly steps: readonly Wire[] },
  makeStore: () => PreferenceStore | Promise<PreferenceStore>,
): Promise<void> {
  if (vector.kind !== 'preferencias-guardadas') {
    throw new TypeError('runPreferenceVector sólo corre vectores de tipo `preferencias-guardadas`');
  }
  const store = await makeStore();
  for (const [index, step] of vector.steps.entries()) {
    const recipientId = step['recipient_id'] as string;
    const scope = step['scope'] as string | null;
    let got: unknown;
    if (step['op'] === 'save') {
      await store.saveChanges(recipientId, step['changes'] as Change[], { scope });
      got = null;
    } else if (step['op'] === 'get') {
      got = await store.getOverrides(recipientId, { scope });
    } else {
      throw new TypeError(`operación desconocida: ${String(step['op'])}`);
    }
    if (!sameJson(got, step['expect'])) {
      throw new Error(
        `${vector.id} paso ${index} (${String(step['note'])}), operación \`${String(step['op'])}\`:\n` +
          `  se esperaba: ${JSON.stringify(step['expect'])}\n` +
          `  se obtuvo:   ${JSON.stringify(got)}`,
      );
    }
  }
}

/** El horario con los nombres que usan los vectores. */
export function quietHoursToWire(quietHours: QuietHours): Wire {
  return {
    enabled: quietHours.enabled,
    start: quietHours.start,
    end: quietHours.end,
    timezone: quietHours.timezone,
  };
}

/**
 * Corre un vector de tipo `silencio-guardado`. Lanza un `Error` en el primer
 * paso que no coincide, diciendo cuál.
 */
export async function runQuietHoursVector(
  vector: {
    readonly id: string;
    readonly kind: string;
    readonly steps: readonly Wire[];
  },
  makeStore: () => QuietHoursStore | Promise<QuietHoursStore>,
): Promise<void> {
  if (vector.kind !== 'silencio-guardado') {
    throw new TypeError('runQuietHoursVector sólo corre vectores de tipo `silencio-guardado`');
  }
  const store = await makeStore();
  for (const [index, step] of vector.steps.entries()) {
    const recipientId = step['recipient_id'] as string;
    let got: unknown;
    if (step['op'] === 'set') {
      await store.setQuietHours(recipientId, parseQuietHours(step['setting']));
      got = null;
    } else if (step['op'] === 'get') {
      const found = await store.getQuietHours(recipientId);
      got = found === null ? null : quietHoursToWire(found);
    } else {
      throw new TypeError(`operación desconocida: ${String(step['op'])}`);
    }
    if (!sameJson(got, step['expect'])) {
      throw new Error(
        `${vector.id} paso ${index} (${String(step['note'])}), operación \`${String(step['op'])}\`:\n` +
          `  se esperaba: ${JSON.stringify(step['expect'])}\n` +
          `  se obtuvo:   ${JSON.stringify(got)}`,
      );
    }
  }
}

async function run(store: NotificationStore, step: Wire): Promise<unknown> {
  const text = (key: string): string => step[key] as string;
  const at = (key: string): Date => new Date(step[key] as number);
  const maybe = (wire: Wire, key: string): Date | null => (wire[key] == null ? null : new Date(wire[key] as number));
  switch (step['op']) {
    case 'add': {
      const result = await store.add(draftFromWire(step['draft'] as Wire), {
        id: text('id'),
        createdAt: at('at_ms'),
        expiresAt: maybe(step, 'expires_at_ms'),
      });
      return { created: result.created, notification: notificationToWire(result.notification) };
    }
    case 'list': {
      const query = step['query'] as Wire;
      const cursor = (query['cursor'] ?? null) as { created_at_ms: number; id: string } | null;
      const page = await store.listFeed({
        recipientId: query['recipient_id'] as string,
        limit: query['limit'] as number,
        cursor: cursor === null ? null : { createdAt: new Date(cursor.created_at_ms), id: cursor.id },
        unreadOnly: query['unread_only'] === true,
        category: (query['category'] ?? null) as string | null,
        scope: (query['scope'] ?? null) as string | null,
        now: maybe(query, 'now_ms'),
      });
      return {
        items: page.items.map(notificationToWire),
        next_cursor:
          page.nextCursor === null
            ? null
            : { created_at_ms: page.nextCursor.createdAt.getTime(), id: page.nextCursor.id },
      };
    }
    case 'count_unread':
      return store.countUnread(text('recipient_id'), {
        scope: step['scope'] as string | null,
        cap: step['cap'] as number | null,
        now: maybe(step, 'now_ms'),
      });
    case 'mark_read':
      return store.markRead(text('id'), text('recipient_id'), at('at_ms'));
    case 'mark_all_read':
      return store.markAllRead(text('recipient_id'), {
        before: at('before_ms'),
        readAt: at('at_ms'),
        scope: step['scope'] as string | null,
        category: step['category'] as string | null,
      });
    case 'get': {
      const found = await store.get(text('id'), text('recipient_id'));
      return found === null ? null : notificationToWire(found);
    }
    case 'delete':
      return store.delete(text('id'), text('recipient_id'));
    case 'purge':
      return store.purge({ now: at('now_ms'), limit: step['limit'] as number });
    default:
      throw new TypeError(`operación desconocida: ${String(step['op'])}`);
  }
}

/** Igualdad de valores JSON, sin depender del orden de las claves. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => sameJson(value, b[index]));
  }
  const left = a as Wire;
  const right = b as Wire;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  );
}

/** Lo que necesita `runHttpVector`: el almacén donde guardar los `add` y el adaptador. */
export interface HttpVectorSetup {
  readonly store: NotificationStore;
  readonly handle: (request: Request) => Promise<Response | null>;
}

/**
 * Corre un vector de tipo `http` contra un adaptador montado en `basePath`.
 * `make` recibe la política, los canales disponibles y el reloj del vector, y
 * arma el adaptador con almacenes vacíos.
 *
 *     await runHttpVector(vector, ({ policy, available, now }) => {
 *       const store = new MemoryStore();
 *       const handle = createInboxHandler({ store, policy, available: () => available, now, ... });
 *       return { store, handle };
 *     });
 */
export async function runHttpVector(
  vector: {
    readonly id: string;
    readonly kind: string;
    readonly policy?: unknown;
    readonly available?: readonly string[];
    readonly retry_ms?: number;
    readonly steps: readonly Wire[];
  },
  make: (setup: {
    policy: Policy;
    available: readonly string[];
    now: () => Date;
    /** Si el vector trae `retry_ms`: la señal y la opción que el adaptador tiene que usar. */
    signal?: InboxSignal;
    retryMs?: number;
  }) => HttpVectorSetup | Promise<HttpVectorSetup>,
  basePath = '/api/avisos',
): Promise<void> {
  if (vector.kind !== 'http') throw new TypeError('runHttpVector sólo corre vectores de tipo `http`');
  let clock = 0;
  const { store, handle } = await make({
    policy: parsePolicy(vector.policy),
    available: vector.available ?? [],
    now: () => new Date(clock),
    ...(vector.retry_ms === undefined ? {} : { signal: new MemorySignal(), retryMs: vector.retry_ms }),
  });
  for (const [index, step] of vector.steps.entries()) {
    const where = `${vector.id} paso ${index} (${String(step['note'])})`;
    if (step['op'] === 'add') {
      const draft = draftFromWire(step['draft'] as Wire);
      const expires = step['expires_at_ms'] as number | undefined;
      await store.add(draft, {
        id: step['id'] as string,
        createdAt: new Date(step['at_ms'] as number),
        expiresAt: expires === undefined ? null : new Date(expires),
      });
      continue;
    }
    clock = step['at_ms'] as number;
    const query = new URLSearchParams(step['query'] as [string, string][]).toString();
    const url = `https://campanita.test${basePath}${step['path'] as string}${query ? `?${query}` : ''}`;
    const init: { method: string; headers: Record<string, string>; body?: string } = {
      method: step['method'] as string,
      headers: { 'x-recipient': JSON.stringify(step['as']) },
    };
    if ('raw_body' in step) init.body = step['raw_body'] as string;
    else if ('body' in step) init.body = JSON.stringify(step['body']);
    const response = await handle(new Request(url, init));
    const expect = step['expect'] as { status: number; body: Wire } | null;
    let got: unknown = null;
    if (response !== null && response.headers.get('content-type') === 'text/event-stream') {
      const watched = Object.keys((expect as unknown as { headers?: Wire } | null)?.headers ?? {});
      got = {
        status: response.status,
        headers: Object.fromEntries(watched.map((key) => [key, response.headers.get(key)])),
        events: await firstEvent(response),
      };
    } else if (response !== null) {
      const body = (await response.json()) as Wire;
      if (expect !== null && expect.status >= 400 && typeof body['error'] === 'object' && body['error'] !== null) {
        const error = body['error'] as Wire;
        const wanted = (expect.body['error'] ?? {}) as Wire;
        const compared: Wire = { code: error['code'] };
        for (const key of ['category', 'channel']) if (key in wanted) compared[key] = error[key];
        got = { status: response.status, body: { error: compared } };
      } else {
        got = { status: response.status, body };
      }
    }
    if (!sameJson(got, expect)) {
      throw new Error(
        `${where}, ${String(step['method'])} ${String(step['path'])}:\n` +
          `  se esperaba: ${JSON.stringify(expect)}\n` +
          `  se obtuvo:   ${JSON.stringify(got)}`,
      );
    }
  }
}

/** Lee un flujo de eventos hasta el primer evento y lo cierra. Devuelve sus campos, sin los comentarios. */
async function firstEvent(response: Response): Promise<Wire[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!(text.includes('data: ') && /data: [^\n]*\n\n/.test(text))) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  const fields: Wire[] = [];
  for (const line of text.split('\n')) {
    if (line === '' && fields.some((f) => f['field'] === 'data')) break;
    if (line === '' || line.startsWith(':')) continue;
    const at = line.indexOf(': ');
    fields.push({ field: line.slice(0, at), value: line.slice(at + 2) });
  }
  return fields;
}

/**
 * Corre un vector de tipo `senal`. Lanza un `Error` en el primer paso que no
 * coincide, diciendo cuál. Una señal entre procesos avisa un poco después de
 * publicar: `settleMs` es cuánto se espera, como mucho, a que lleguen los
 * avisos (y, si no se espera ninguno, cuánto se espera para ver que no llegue
 * nada).
 */
export async function runSignalVector(
  vector: { readonly id: string; readonly kind: string; readonly steps: readonly Wire[] },
  makeSignal: () => InboxSignal | Promise<InboxSignal>,
  options: { settleMs?: number } = {},
): Promise<void> {
  if (vector.kind !== 'senal') throw new TypeError('runSignalVector sólo corre vectores de tipo `senal`');
  const signal = await makeSignal();
  const settle = options.settleMs ?? 0;
  const received: string[] = [];
  const stops = new Map<string, () => Promise<void>>();
  for (const [index, step] of vector.steps.entries()) {
    let got: unknown = null;
    if (step['op'] === 'subscribe') {
      const name = step['listener'] as string;
      stops.set(name, await signal.subscribe(step['recipient_id'] as string, () => received.push(name)));
    } else if (step['op'] === 'unsubscribe') {
      const name = step['listener'] as string;
      await stops.get(name)!();
      stops.delete(name);
    } else if (step['op'] === 'publish') {
      received.length = 0;
      await signal.publish(step['recipient_id'] as string);
      const expected = (step['expect'] as string[]).length;
      for (let waited = 0; settle > 0 && waited < settle && (received.length < expected || expected === 0); waited += 10) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      got = [...received];
    } else {
      throw new TypeError(`operación desconocida: ${String(step['op'])}`);
    }
    if (!sameJson(got, step['expect'])) {
      throw new Error(
        `${vector.id} paso ${index} (${String(step['note'])}), operación \`${String(step['op'])}\`:\n` +
          `  se esperaba: ${JSON.stringify(step['expect'])}\n` +
          `  se obtuvo:   ${JSON.stringify(got)}`,
      );
    }
  }
  for (const stop of stops.values()) await stop();
}

/** Para `runHttpVector`: el destinatario que el vector puso en el pedido. */
export function recipientFromVectorRequest(request: Request): string | null {
  const raw = request.headers.get('x-recipient');
  return raw === null ? null : (JSON.parse(raw) as string | null);
}

/** Una entrada del registro con los nombres y las fechas que usan los vectores. */
export function entryToWire(entry: DeliveryEntry): Wire {
  return {
    notification_id: entry.notificationId,
    recipient_id: entry.recipientId,
    channel: entry.channel,
    outcome: entry.outcome,
    attempts: entry.attempts,
    last_attempt_at_ms: entry.lastAttemptAt.getTime(),
    next_attempt_at_ms: entry.nextAttemptAt === null ? null : entry.nextAttemptAt.getTime(),
    provider_message_id: entry.providerMessageId,
    error: entry.error,
  };
}

function entryFromWire(wire: Wire): DeliveryEntry {
  const next = wire['next_attempt_at_ms'] as number | null;
  return {
    notificationId: wire['notification_id'] as string,
    recipientId: wire['recipient_id'] as string,
    channel: wire['channel'] as string,
    outcome: wire['outcome'] as DeliveryOutcome,
    attempts: wire['attempts'] as number,
    lastAttemptAt: new Date(wire['last_attempt_at_ms'] as number),
    nextAttemptAt: next === null ? null : new Date(next),
    providerMessageId: wire['provider_message_id'] as string | null,
    error: wire['error'] as string | null,
  };
}

/**
 * Corre un vector de tipo `registro`. Lanza un `Error` en el primer paso que no
 * coincide, diciendo cuál.
 */
export async function runDeliveryLogVector(
  vector: {
    readonly id: string;
    readonly kind: string;
    readonly steps: readonly Wire[];
  },
  makeStore: () => DeliveryLogStore | Promise<DeliveryLogStore>,
): Promise<void> {
  if (vector.kind !== 'registro') {
    throw new TypeError('runDeliveryLogVector sólo corre vectores de tipo `registro`');
  }
  const store = await makeStore();
  for (const [index, step] of vector.steps.entries()) {
    let got: unknown;
    try {
      if (step['op'] === 'save') {
        await store.save(entryFromWire(step['entry'] as Wire));
        got = null;
      } else if (step['op'] === 'list') {
        got = (await store.list(step['notification_id'] as string)).map(entryToWire);
      } else if (step['op'] === 'due') {
        const found = await store.due({
          now: new Date(step['now_ms'] as number),
          limit: step['limit'] as number,
          claimUntil: new Date(step['claim_until_ms'] as number),
        });
        got = found.map(entryToWire);
      } else {
        throw new TypeError(`operación desconocida: ${String(step['op'])}`);
      }
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      got = { error: error.reason };
    }
    if (!sameJson(got, step['expect'])) {
      throw new Error(
        `${vector.id} paso ${index} (${String(step['note'])}), operación \`${String(step['op'])}\`:\n` +
          `  se esperaba: ${JSON.stringify(step['expect'])}\n` +
          `  se obtuvo:   ${JSON.stringify(got)}`,
      );
    }
  }
}
