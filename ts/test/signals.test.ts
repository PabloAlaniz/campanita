/** La señal de cambios y el flujo de `/events`. */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MemorySignal,
  MemoryPreferenceStore,
  MemoryStore,
  Notifier,
  parseCatalog,
  parsePolicy,
  runSignalVector,
  type Draft,
} from '../src/index.js';
import { createInboxHandler } from '../src/http/index.js';

const DIR = fileURLToPath(new URL('../../spec/vectors/senal', import.meta.url));
const files = readdirSync(DIR).filter((file) => file.endsWith('.json')).sort();
const T0 = new Date('2030-01-01T00:00:00.000Z');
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

describe('señal: memory', () => {
  it('hay secuencias', () => expect(files.length).toBeGreaterThanOrEqual(1));
  for (const file of files) {
    it(file.replace('.json', ''), async () => {
      await runSignalVector(JSON.parse(readFileSync(join(DIR, file), 'utf8')), () => new MemorySignal());
    });
  }

  it('un oyente que falla no corta a los demás', async () => {
    const signal = new MemorySignal();
    const got: string[] = [];
    await signal.subscribe('ana', () => {
      throw new Error('roto');
    });
    await signal.subscribe('ana', () => got.push('b'));
    await signal.publish('ana');
    expect(got).toEqual(['b']);
  });
});

it('el recorrido publica lo nuevo y no lo repetido', async () => {
  const policy = parsePolicy({ activity: { inapp: { default: true, locked: true } } });
  const catalog = parseCatalog(
    {
      nota: { category: 'activity', title: 'Hola' },
      grupo: { category: 'activity', title: 'Hola', audience: 'group' },
    },
    policy,
  );
  const signal = new MemorySignal();
  const heard: string[] = [];
  for (const who of ['ana', 'equipo', 'beto']) await signal.subscribe(who, () => heard.push(who));
  const notifier = new Notifier({ policy, catalog, store: new MemoryStore(), preferences: new MemoryPreferenceStore(), signal });
  await notifier.notify({ type: 'nota', recipient_id: 'ana', dedupe_key: 'k' });
  await notifier.notify({ type: 'nota', recipient_id: 'ana', dedupe_key: 'k' });
  expect(heard).toEqual(['ana']);
  heard.length = 0;
  await notifier.notify({ type: 'grupo', recipient_id: 'equipo' }, { members: [{ recipient_id: 'beto', id: 'c1' }] });
  expect(heard).toEqual(['equipo', 'beto']);
});

/** Lee un trozo del flujo, con un tope de espera. */
async function next(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('no llegó nada')), 2000));
  const { value } = await Promise.race([reader.read(), timeout]);
  return new TextDecoder().decode(value);
}

function setup(options: { retryMs?: number; keepaliveMs?: number } = {}) {
  const store = new MemoryStore();
  const signal = new MemorySignal();
  const handle = createInboxHandler({
    store,
    resolveRecipient: (request) => request.headers.get('x-who'),
    signal,
    now: () => T0,
    ...options,
  });
  const ask = (method: string, path: string): Promise<Response | null> =>
    handle(new Request(`https://x.test${path}`, { method, headers: { 'x-who': 'ana' } }));
  return { store, signal, ask };
}

describe('el flujo de /events', () => {
  it('avisa cuando cambia, y sólo entonces', async () => {
    const { store, signal, ask } = setup();
    await store.add(draft(), { id: 'n1', createdAt: T0 });
    await store.add(draft(), { id: 'n2', createdAt: T0 });
    const response = (await ask('GET', '/events'))!;
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const reader = response.body!.getReader();
    expect(await next(reader)).toBe('event: unread\ndata: {"count":2,"capped":false}\n\n');
    await signal.publish('ana'); // nada cambió: no sale nada
    await signal.publish('beto'); // es de otra persona
    await store.markRead('n1', 'ana', T0);
    await signal.publish('ana');
    expect(await next(reader)).toBe('event: unread\ndata: {"count":1,"capped":false}\n\n');
    await reader.cancel();
    expect(signal.size).toBe(0);
  });

  it('marcar por HTTP avisa a las otras pestañas', async () => {
    const { store, ask } = setup();
    await store.add(draft(), { id: 'n1', createdAt: T0 });
    const reader = (await ask('GET', '/events'))!.body!.getReader();
    await next(reader);
    await ask('POST', '/feed/n1/read');
    expect(await next(reader)).toBe('event: unread\ndata: {"count":0,"capped":false}\n\n');
    await ask('DELETE', '/feed/n1');
    await reader.cancel();
  });

  it('empieza con retry y, sin eventos, manda un comentario', async () => {
    const { ask } = setup({ retryMs: 2000, keepaliveMs: 20 });
    const reader = (await ask('GET', '/events'))!.body!.getReader();
    expect(await next(reader)).toMatch(/^retry: 2000\nevent: unread\n/);
    expect(await next(reader)).toMatch(/^:/);
    await reader.cancel();
  });

  it('las opciones se validan', () => {
    expect(() => createInboxHandler({ store: new MemoryStore(), resolveRecipient: () => null, retryMs: 0 })).toThrow(
      /retryMs/,
    );
  });

  it('sin señal, /events no es una ruta', async () => {
    const handle = createInboxHandler({ store: new MemoryStore(), resolveRecipient: () => 'ana' });
    expect(await handle(new Request('https://x.test/events'))).toBeNull();
  });
});
