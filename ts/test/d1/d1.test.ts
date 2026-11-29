/**
 * Los almacenes de D1 contra una base D1 de verdad (la del runtime local de
 * Workers), con las mismas secuencias del spec que corre el almacén en memoria.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  D1DeliveryLog,
  D1PreferenceStore,
  D1QuietHoursStore,
  D1Store,
  d1Schema,
  EmailChannel,
  Notifier,
  parseCatalog,
  parsePolicy,
  parseQuietHours,
  recipientFromVectorRequest,
  runHttpVector,
  runPreferenceVector,
  runDeliveryLogVector,
  runQuietHoursVector,
  runStoreVector,
  StoreError,
  type D1Like,
  type Draft,
} from '../../src/index.js';
import { createInboxHandler } from '../../src/http/index.js';

const SPEC = fileURLToPath(new URL('../../../spec/vectors', import.meta.url));
const files = (folder: string): string[] =>
  readdirSync(join(SPEC, folder))
    .filter((file) => file.endsWith('.json'))
    .sort();
const load = (folder: string, file: string): never =>
  JSON.parse(readFileSync(join(SPEC, folder, file), 'utf8')) as never;

let mf: Miniflare;
let db: D1Like;
let counter = 0;
/** Una tabla nueva por test: cada secuencia necesita un almacén vacío. */
const table = (): string => `t_${(counter += 1)}`;

const store = async (): Promise<D1Store> => {
  const made = new D1Store(db, { table: table() });
  await made.createSchema();
  return made;
};
const preferences = async (): Promise<D1PreferenceStore> => {
  const made = new D1PreferenceStore(db, { table: table() });
  await made.createSchema();
  return made;
};

const deliveryLog = async (): Promise<D1DeliveryLog> => {
  const made = new D1DeliveryLog(db, { table: table() });
  await made.createSchema();
  return made;
};

const quietHours = async (): Promise<D1QuietHoursStore> => {
  const made = new D1QuietHoursStore(db, { table: table() });
  await made.createSchema();
  return made;
};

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
const T0 = new Date('2030-01-01T00:00:00.000Z');

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    compatibilityDate: '2026-07-01',
    d1Databases: { DB: 'campanita-test' },
  });
  // El binding real de D1 cumple `D1Like` sin adaptar nada.
  db = await mf.getD1Database('DB');
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
});

describe('D1Store', () => {
  for (const file of files('bandeja')) {
    it(`bandeja/${file.replace('.json', '')}`, async () => {
      await runStoreVector(load('bandeja', file), store);
    });
  }

  it('veinte pedidos a la vez con la misma clave dejan un solo aviso', async () => {
    const made = await store();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        made.add(draft({ dedupeKey: 'k', title: `intento ${index}` }), { id: `n${index}`, createdAt: T0 }),
      ),
    );
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(new Set(results.map((result) => result.notification.id)).size).toBe(1);
    expect(await made.countUnread('ana')).toBe(1);
  });

  it('dos pedidos a la vez con el mismo identificador: uno entra y el otro se rechaza', async () => {
    const made = await store();
    const results = await Promise.allSettled([
      made.add(draft({ title: 'uno' }), { id: 'igual', createdAt: T0 }),
      made.add(draft({ title: 'dos' }), { id: 'igual', createdAt: T0 }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toEqual(new StoreError('duplicate_id'));
    expect(await made.countUnread('ana')).toBe(1);
  });

  it('el payload vuelve igual, con lo que JSON puede guardar', async () => {
    const made = await store();
    const payload = { texto: 'ñandú 🔔', lista: [1, 2.5, null, true], anidado: { a: { b: [] } }, grande: 9007199254740991 };
    await made.add(draft({ payload }), { id: 'n1', createdAt: T0 });
    const page = await made.listFeed({ recipientId: 'ana', limit: 5 });
    expect(page.items[0]?.payload).toEqual(payload);
    expect(page.items[0]?.createdAt.toISOString()).toBe('2030-01-01T00:00:00.000Z');
  });

  it('las fechas conservan los milisegundos', async () => {
    const made = await store();
    const at = new Date('2030-01-01T12:34:56.789Z');
    await made.add(draft(), { id: 'n1', createdAt: at });
    await made.markRead('n1', 'ana', new Date('2030-01-02T00:00:00.001Z'));
    const [item] = (await made.listFeed({ recipientId: 'ana', limit: 5 })).items;
    expect([item?.createdAt.toISOString(), item?.readAt?.toISOString()]).toEqual([
      '2030-01-01T12:34:56.789Z',
      '2030-01-02T00:00:00.001Z',
    ]);
  });

  it('el nombre de la tabla se valida', () => {
    expect(() => new D1Store(db, { table: 'x; DROP TABLE y' })).toThrow(/identificador/);
    expect(() => new D1PreferenceStore(db, { table: 'a b' })).toThrow(/identificador/);
    expect(() => d1Schema({ notifications: 'x-y' })).toThrow(/identificador/);
  });

  it('createSchema se puede correr dos veces', async () => {
    const made = await store();
    await made.createSchema();
    await made.add(draft(), { id: 'n1', createdAt: T0 });
    await made.createSchema();
    expect(await made.countUnread('ana')).toBe(1);
  });

  it('a una tabla de una versión anterior le agrega el vencimiento', async () => {
    const name = table();
    // La tabla como la creaba la versión anterior, con un aviso guardado.
    await db
      .prepare(
        `CREATE TABLE ${name} (id TEXT PRIMARY KEY, recipient_id TEXT NOT NULL, type TEXT NOT NULL,
category TEXT NOT NULL, title TEXT NOT NULL, body TEXT, action_url TEXT, payload TEXT NOT NULL,
scope TEXT, dedupe_key TEXT, created_at_ms INTEGER NOT NULL, read_at_ms INTEGER)`,
      )
      .run();
    await db
      .prepare(`INSERT INTO ${name} VALUES ('viejo', 'ana', 'nota', 'activity', 'Aviso', NULL, NULL, '{}', NULL, NULL, 1000, NULL)`)
      .run();
    const made = new D1Store(db, { table: name });
    await made.createSchema();
    await made.createSchema();
    await made.add(draft(), { id: 'nuevo', createdAt: T0, expiresAt: new Date(T0.getTime() + 10_000) });
    const page = await made.listFeed({ recipientId: 'ana', limit: 10, now: new Date(T0.getTime() + 10_000) });
    expect(page.items.map((item) => [item.id, item.expiresAt])).toEqual([['viejo', null]]);
  });
});

describe('D1PreferenceStore', () => {
  for (const file of files('preferencias-guardadas')) {
    it(`preferencias-guardadas/${file.replace('.json', '')}`, async () => {
      await runPreferenceVector(load('preferencias-guardadas', file), preferences);
    });
  }

  it('guarda todos los cambios o ninguno', async () => {
    const made = await preferences();
    await made.saveChanges('ana', [{ category: 'activity', channel: 'email', enabled: true }]);
    const roto = [
      { category: 'digest', channel: 'email', enabled: false },
      { category: 'digest', channel: null as unknown as string, enabled: true },
    ];
    await expect(made.saveChanges('ana', roto)).rejects.toThrow();
    expect(await made.getOverrides('ana')).toEqual({ activity: { email: true } });
  });
});

it('el recorrido completo sobre D1', async () => {
  const policy = parsePolicy({
    security: { inapp: { default: true, locked: true }, email: { default: true, locked: true } },
    activity: { inapp: { default: true, locked: true }, email: { default: false } },
  });
  const catalog = parseCatalog(
    {
      'login.new': { category: 'security', title: 'Nuevo inicio de sesión desde {device}' },
      'comment.new': { category: 'activity', title: '{author} comentó' },
    },
    policy,
  );
  const sent: string[] = [];
  const notifications = await store();
  const saved = await preferences();
  const notifier = new Notifier({
    policy,
    catalog,
    store: notifications,
    preferences: saved,
    channels: [
      new EmailChannel({
        transport: {
          async send(message) {
            sent.push(`${message.to}: ${message.subject}`);
            return { outcome: 'sent' };
          },
        },
        sender: 'avisos@example.com',
        resolveAddress: (id) => `${id}@example.com`,
      }),
    ],
  });

  const comment = { type: 'comment.new', recipient_id: 'ana', payload: { author: 'Beto' } };
  expect((await notifier.notify(comment)).deliveries.size).toBe(0);
  await saved.saveChanges('ana', [{ category: 'activity', channel: 'email', enabled: true }]);
  expect((await notifier.notify(comment)).deliveries.get('email')?.outcome).toBe('sent');
  const login = { type: 'login.new', recipient_id: 'ana', payload: { device: 'Firefox' }, dedupe_key: 'l-1' };
  expect((await notifier.notify(login)).created).toBe(true);
  expect((await notifier.notify(login)).created).toBe(false);

  expect(sent).toEqual(['ana@example.com: Beto comentó', 'ana@example.com: Nuevo inicio de sesión desde Firefox']);
  expect(await notifications.countUnread('ana')).toBe(3);
});

describe('D1DeliveryLog', () => {
  for (const file of files('registro')) {
    it(`registro/${file.replace('.json', '')}`, async () => {
      await runDeliveryLogVector(load('registro', file), deliveryLog);
    });
  }
});

describe('D1QuietHoursStore', () => {
  for (const file of files('silencio-guardado')) {
    it(`silencio-guardado/${file.replace('.json', '')}`, async () => {
      await runQuietHoursVector(load('silencio-guardado', file), quietHours);
    });
  }

  it('createSchema se puede correr dos veces', async () => {
    const made = await quietHours();
    await made.setQuietHours(
      'ana',
      parseQuietHours({
        enabled: true,
        start: '22:00',
        end: '08:00',
        timezone: 'UTC',
      }),
    );
    await made.createSchema();
    expect((await made.getQuietHours('ana'))?.start).toBe('22:00');
  });

  it('el nombre de la tabla se valida', () => {
    expect(() => new D1QuietHoursStore(db, { table: 'x; DROP TABLE y' })).toThrow(/identificador/);
    expect(() => d1Schema({ quietHours: 'x-y' })).toThrow(/identificador/);
  });
});

it('no molestar sobre D1: lo no urgente se silencia', async () => {
  const policy = parsePolicy({
    activity: {
      inapp: { default: true, locked: true },
      email: { default: true },
      sms: { default: true, urgent: true },
    },
  });
  const sent: string[] = [];
  const channel = (id: string) => ({
    id,
    send: async () => {
      sent.push(id);
      return { outcome: 'sent' as const };
    },
  });
  const quiet = await quietHours();
  await quiet.setQuietHours(
    'ana',
    parseQuietHours({
      enabled: true,
      start: '22:00',
      end: '08:00',
      timezone: 'UTC',
    }),
  );
  const notifier = new Notifier({
    policy,
    catalog: parseCatalog({ nota: { category: 'activity', title: 'Hola' } }, policy),
    store: await store(),
    preferences: await preferences(),
    channels: [channel('email'), channel('sms')],
    quietHours: quiet,
  });
  const result = await notifier.notify(
    { type: 'nota', recipient_id: 'ana' },
    { createdAt: new Date('2030-01-15T23:00:00Z') },
  );
  expect(Object.fromEntries([...result.deliveries].map(([id, d]) => [id, d.outcome]))).toEqual({
    email: 'silenced',
    sms: 'sent',
  });
  expect(sent).toEqual(['sms']);
});

describe('la bandeja por HTTP sobre D1', () => {
  it.each(files('http'))('%s', async (file) => {
    await runHttpVector(load('http', file), async ({ policy, available, now, signal, retryMs }) => {
      const notifications = await store();
      const handle = createInboxHandler({
        store: notifications,
        basePath: '/api/avisos',
        resolveRecipient: recipientFromVectorRequest,
        policy,
        preferences: await preferences(),
        quietHours: await quietHours(),
        available: () => available,
        now,
        ...(signal ? { signal, retryMs } : {}),
      });
      return { store: notifications, handle };
    });
  });
});
