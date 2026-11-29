/**
 * Señales incluidas: el aviso de que la bandeja de alguien cambió.
 *
 * Cumplen `InboxSignal` y pasan las secuencias de `spec/vectors/senal/`.
 * `MemorySignal` sirve dentro de un proceso (o de un isolate); `PostgresSignal`
 * reparte el aviso entre todos los procesos conectados a la misma base, con
 * `LISTEN`/`NOTIFY`.
 */
import type { InboxSignal } from './ports.js';
import type { PostgresLike } from './stores/postgres.js';

type Listener = () => void;

/** La señal dentro del proceso. Con varios procesos, cada uno sólo se entera de lo suyo. */
export class MemorySignal implements InboxSignal {
  readonly #listeners = new Map<string, Set<{ listener: Listener }>>();

  async subscribe(recipientId: string, listener: Listener): Promise<() => Promise<void>> {
    // Un envoltorio por suscripción: el mismo oyente puede suscribirse dos veces.
    const entry = { listener };
    let mine = this.#listeners.get(recipientId);
    if (mine === undefined) {
      mine = new Set();
      this.#listeners.set(recipientId, mine);
    }
    mine.add(entry);
    return async () => {
      const current = this.#listeners.get(recipientId);
      current?.delete(entry);
      if (current?.size === 0) this.#listeners.delete(recipientId);
    };
  }

  async publish(recipientId: string): Promise<void> {
    this.notifyLocal(recipientId);
  }

  /** Avisa a los oyentes de este proceso. Un oyente que falla no corta a los demás. */
  notifyLocal(recipientId: string): void {
    for (const { listener } of [...(this.#listeners.get(recipientId) ?? [])]) {
      try {
        listener();
      } catch {
        // Un oyente roto no impide avisarles a los demás.
      }
    }
  }

  /** Cuántos destinatarios tienen a alguien escuchando. Para pruebas. */
  get size(): number {
    return this.#listeners.size;
  }
}

/**
 * Lo que `PostgresSignal` necesita para escuchar: una conexión propia que
 * llame a `onPayload` con el texto de cada `NOTIFY` del canal.
 * `fromPgClient` y `fromPostgresJsListen` adaptan los drivers más comunes.
 */
export interface PostgresListenLike {
  listen(channel: string, onPayload: (payload: string) => void): Promise<() => Promise<void>>;
}

/** Lo que `fromPgClient` usa de un `Client` de `pg` ya conectado. */
export interface PgClientLike {
  query(text: string): Promise<unknown>;
  on(event: 'notification', listener: (message: { channel: string; payload?: string | undefined }) => void): unknown;
  off(event: 'notification', listener: (message: { channel: string; payload?: string | undefined }) => void): unknown;
}

/** Adapta un `Client` de `pg`, conectado y sólo para escuchar. */
export function fromPgClient(client: PgClientLike): PostgresListenLike {
  return {
    async listen(channel, onPayload) {
      const handler = (message: { channel: string; payload?: string | undefined }): void => {
        if (message.channel === channel) onPayload(message.payload ?? '');
      };
      client.on('notification', handler);
      await client.query(`LISTEN ${channel}`);
      return async () => {
        client.off('notification', handler);
        await client.query(`UNLISTEN ${channel}`);
      };
    },
  };
}

/** Lo que `fromPostgresJsListen` usa de una instancia de postgres.js. */
export interface PostgresJsListenLike {
  listen(channel: string, onNotify: (payload: string) => void): Promise<{ unlisten(): Promise<unknown> }>;
}

/** Adapta una instancia de postgres.js, que abre su propia conexión para escuchar. */
export function fromPostgresJsListen(sql: PostgresJsListenLike): PostgresListenLike {
  return {
    async listen(channel, onPayload) {
      const listening = await sql.listen(channel, onPayload);
      return async () => {
        await listening.unlisten();
      };
    },
  };
}

const CHANNEL = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * La señal sobre Postgres, con `LISTEN`/`NOTIFY` en un solo canal. El
 * destinatario viaja como el texto del aviso, que en Postgres tiene hasta
 * 7999 bytes. `start()` empieza a escuchar y `close()` deja de hacerlo.
 */
export class PostgresSignal implements InboxSignal {
  readonly #listen: PostgresListenLike;
  readonly #db: PostgresLike;
  readonly #channel: string;
  readonly #local = new MemorySignal();
  #stop: (() => Promise<void>) | null = null;

  constructor(options: { listen: PostgresListenLike; db: PostgresLike; channel?: string }) {
    const channel = options.channel ?? 'campanita_inbox';
    if (!CHANNEL.test(channel)) throw new TypeError('el canal tiene que ser un identificador en minúsculas');
    this.#listen = options.listen;
    this.#db = options.db;
    this.#channel = channel;
  }

  /** Empieza a escuchar. Hay que llamarla una vez, antes de suscribir. */
  async start(): Promise<void> {
    if (this.#stop !== null) return;
    this.#stop = await this.#listen.listen(this.#channel, (payload) => this.#local.notifyLocal(payload));
  }

  /** Deja de escuchar. No cierra las conexiones. */
  async close(): Promise<void> {
    const stop = this.#stop;
    this.#stop = null;
    await stop?.();
  }

  async subscribe(recipientId: string, listener: Listener): Promise<() => Promise<void>> {
    if (this.#stop === null) throw new Error('PostgresSignal: llamá a start() antes de suscribir');
    return this.#local.subscribe(recipientId, listener);
  }

  async publish(recipientId: string): Promise<void> {
    await this.#db.query('SELECT pg_notify($1, $2)', [this.#channel, recipientId]);
  }
}
