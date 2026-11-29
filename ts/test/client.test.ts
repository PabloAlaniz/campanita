/** El cliente y el store contra el adaptador de verdad, sobre un almacén en memoria. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore, type Draft } from '../src/index.js';
import { createInboxHandler } from '../src/http/index.js';
import { createInboxClient, createInboxStore, InboxRequestError } from '../src/client/index.js';

const draft = (changes: Partial<Draft> = {}): Draft => ({
  recipientId: 'ana',
  type: 'nota',
  category: 'activity',
  title: 'Aviso',
  body: null,
  actionUrl: null,
  payload: {},
  scope: null,
  dedupeKey: null,
  ...changes,
});

function setup(options: { failMarks?: boolean } = {}) {
  const store = new MemoryStore();
  const handle = createInboxHandler({ store, basePath: '/avisos', resolveRecipient: () => 'ana' });
  const calls: string[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    calls.push(`${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`);
    if (options.failMarks && request.method === 'POST') return new Response('caído', { status: 502 });
    return (await handle(request)) ?? new Response(null, { status: 404 });
  };
  const client = createInboxClient({ baseUrl: 'https://api.test/avisos/', fetch });
  const add = (id: string, at: number, changes: Partial<Draft> = {}) =>
    store.add(draft(changes), { id, createdAt: new Date(at) });
  return { store, client, calls, add };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('el cliente', () => {
  it('lee, cuenta y marca', async () => {
    const { client, add } = setup();
    await add('n1', 1000);
    await add('n2', 2000, { scope: 'acme' });
    await add('n3', 3000, { scope: 'otro' });
    expect((await client.feed({ scope: 'acme' })).items.map((i) => i.id)).toEqual(['n2', 'n1']);
    expect(await client.unreadCount({ cap: 2 })).toEqual({ count: 2, capped: true });
    expect(await client.markRead('n1')).toBe(true);
    expect(await client.markAllRead({ before: new Date(2001).toISOString(), scope: 'acme' })).toBe(1);
    expect(await client.unreadCount()).toEqual({ count: 1, capped: false });
  });

  it('borra un aviso, también uno cuyo id es `read-all`', async () => {
    const { client, add } = setup();
    await add('n1', 1000);
    await add('read-all', 2000);
    expect(await client.deleteItem('n1')).toBe(true);
    expect(await client.deleteItem('n1')).toBe(false);
    expect(await client.deleteItem('read-all')).toBe(true);
    expect((await client.feed()).items).toEqual([]);
  });

  it('un error del contrato llega con su código', async () => {
    const { client } = setup();
    const error = await client.feed({ limit: 500 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InboxRequestError);
    expect(error).toMatchObject({ status: 400, code: 'invalid_limit' });
  });

  it('una respuesta que no es del contrato llega sin código', async () => {
    const { client } = setup({ failMarks: true });
    await expect(client.markRead('x')).rejects.toMatchObject({ status: 502, code: null });
  });
});

describe('el store', () => {
  it('carga al suscribirse y mira el contador mientras alguien escucha', async () => {
    vi.useFakeTimers();
    const { client, calls, add } = setup();
    await add('n1', 1000);
    const inbox = createInboxStore(client, { pollMs: 1000 });
    const seen: number[] = [];
    const off = inbox.subscribe(() => seen.push(inbox.getSnapshot().unread.count));
    await vi.waitFor(() => expect(inbox.getSnapshot().status).toBe('ready'));
    expect(inbox.getSnapshot().items.map((i) => i.id)).toEqual(['n1']);

    calls.length = 0;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toEqual(['GET /avisos/unread-count?cap=99']);

    await add('n2', 2000);
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toContain('GET /avisos/feed?limit=20');
    expect(inbox.getSnapshot().items.map((i) => i.id)).toEqual(['n2', 'n1']);
    expect(seen.at(-1)).toBe(2);

    off();
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toEqual([]);
  });

  it('pagina sin repetir', async () => {
    const { client, add } = setup();
    for (let i = 1; i <= 5; i += 1) await add(`n${i}`, i * 1000);
    const inbox = createInboxStore(client, { pageSize: 2, pollMs: 0 });
    await inbox.refresh();
    expect(inbox.getSnapshot().hasMore).toBe(true);
    await inbox.loadMore();
    await inbox.loadMore();
    expect(inbox.getSnapshot().items.map((i) => i.id)).toEqual(['n5', 'n4', 'n3', 'n2', 'n1']);
    expect(inbox.getSnapshot().hasMore).toBe(false);
  });

  it('marcar todo corta en lo que se vio, no en lo que llegó después', async () => {
    const { client, add, store } = setup();
    await add('n1', 1000);
    await add('n2', 2000);
    const inbox = createInboxStore(client, { pollMs: 0 });
    await inbox.refresh();
    await add('n3', 3000);
    await inbox.markAllRead();
    const page = await store.listFeed({ recipientId: 'ana', limit: 10 });
    expect(page.items.map((n) => [n.id, n.readAt !== null])).toEqual([
      ['n3', false],
      ['n2', true],
      ['n1', true],
    ]);
    expect(inbox.getSnapshot().unread).toEqual({ count: 1, capped: false });
  });

  it('el mismo milisegundo que el último visto también se marca', async () => {
    const { client, add, store } = setup();
    await add('n1', 1000);
    const inbox = createInboxStore(client, { pollMs: 0 });
    await inbox.refresh();
    await inbox.markAllRead();
    expect(await store.countUnread('ana')).toBe(0);
  });

  it('si el servidor falla, vuelve atrás y avisa', async () => {
    const { client, add } = setup({ failMarks: true });
    await add('n1', 1000);
    const inbox = createInboxStore(client, { pollMs: 0 });
    await inbox.refresh();
    const states: Array<string | null> = [];
    inbox.subscribe(() => states.push(inbox.getSnapshot().items[0]!.read_at));
    await inbox.markRead('n1');
    expect(states[0]).not.toBeNull();
    expect(inbox.getSnapshot().items[0]!.read_at).toBeNull();
    expect(inbox.getSnapshot().unread.count).toBe(1);
    expect(inbox.getSnapshot().error).toBeInstanceOf(InboxRequestError);
    inbox.stop();
  });
});

/** Un `EventSource` de juguete: el test decide qué llega y cuándo se cierra. */
class FakeEvents {
  readyState = 0;
  closed = false;
  readonly listeners: { unread: ((event: { data: string }) => void)[]; error: (() => void)[] } = {
    unread: [],
    error: [],
  };
  constructor(readonly url: string) {}
  addEventListener(type: 'unread' | 'error', listener: never): void {
    this.listeners[type].push(listener);
  }
  emit(count: number): void {
    for (const listener of this.listeners.unread) listener({ data: JSON.stringify({ count, capped: false }) });
  }
  fail(): void {
    this.readyState = 2;
    for (const listener of this.listeners.error) listener();
  }
  close(): void {
    this.closed = true;
  }
}

describe('el store en vivo', () => {
  it('escucha /events y pide la página sólo cuando el contador cambia', async () => {
    vi.useFakeTimers();
    const { client, calls, add } = setup();
    await add('n1', 1000);
    const opened: FakeEvents[] = [];
    const inbox = createInboxStore(client, {
      live: true,
      pollMs: 1000,
      scope: 'acme',
      eventSource: (url) => {
        const made = new FakeEvents(url);
        opened.push(made);
        return made;
      },
    });
    const off = inbox.subscribe(() => {});
    await vi.waitFor(() => expect(inbox.getSnapshot().status).toBe('ready'));
    expect(opened.map((e) => e.url)).toEqual(['https://api.test/avisos/events?scope=acme&cap=99']);

    calls.length = 0;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toEqual([]); // en vivo no pregunta

    opened[0]!.emit(1); // el mismo contador: nada
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([]);

    await add('n2', 2000);
    opened[0]!.emit(2);
    await vi.waitFor(() => expect(inbox.getSnapshot().items.map((i) => i.id)).toEqual(['n2', 'n1']));

    off();
    expect(opened[0]!.closed).toBe(true);
  });

  it('si el flujo se cierra, vuelve a preguntar', async () => {
    vi.useFakeTimers();
    const { client, calls, add } = setup();
    await add('n1', 1000);
    let events: FakeEvents | undefined;
    const inbox = createInboxStore(client, {
      live: true,
      pollMs: 1000,
      eventSource: (url) => (events = new FakeEvents(url)),
    });
    const off = inbox.subscribe(() => {});
    await vi.waitFor(() => expect(inbox.getSnapshot().status).toBe('ready'));
    events!.fail();
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toEqual(['GET /avisos/unread-count?cap=99']);
    off();
  });
});

describe('el store pregunta con cuidado', () => {
  it('si falla, espera cada vez más, hasta el tope', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    let down = true;
    const times: number[] = [];
    const client = createInboxClient({
      baseUrl: 'https://api.test/avisos',
      fetch: async (input) => {
        if (input.includes('unread-count')) times.push(Date.now());
        if (down) return new Response('caído', { status: 502 });
        return new Response(JSON.stringify(input.includes('feed') ? { items: [], next_cursor: null } : { count: 0, capped: false }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const inbox = createInboxStore(client, { pollMs: 1000, maxPollMs: 4000 });
    const off = inbox.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    times.length = 0;
    const start = Date.now();
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 4000);
    expect(times.map((t) => t - start)).toEqual([1000, 3000, 7000, 11000]);
    down = false;
    await vi.advanceTimersByTimeAsync(4000);
    times.length = 0;
    await vi.advanceTimersByTimeAsync(1000);
    expect(times.length).toBe(1); // recuperado, vuelve a pollMs
    off();
    vi.restoreAllMocks();
  });

  it('con la pestaña oculta no pregunta, y al volver pregunta enseguida', async () => {
    vi.useFakeTimers();
    const listeners: (() => void)[] = [];
    const fakeDocument = {
      visibilityState: 'hidden',
      addEventListener: (_: string, listener: () => void) => listeners.push(listener),
      removeEventListener: () => {},
    };
    vi.stubGlobal('document', fakeDocument);
    const { client, calls } = setup();
    const inbox = createInboxStore(client, { pollMs: 1000 });
    const off = inbox.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([]);
    fakeDocument.visibilityState = 'visible';
    for (const listener of listeners) listener();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['GET /avisos/unread-count?cap=99']);
    off();
    vi.unstubAllGlobals();
  });
});
