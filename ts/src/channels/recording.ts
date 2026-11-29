/**
 * Un canal que anota lo que recibe, para los tests de quien integra.
 *
 * Se usa en lugar de un canal real, con el `Notifier` de verdad y un almacén
 * en memoria: así el test pasa por la política, las preferencias, la
 * deduplicación y el horario de no molestar, igual que en producción, y sólo
 * cambia el borde.
 */
import type { Notification } from '../core/inbox.js';
import type { DeliveryChannel, DeliveryResult } from '../ports.js';

/** Lo que contesta el canal: un resultado fijo, o uno que depende del aviso. */
export type RecordingReply = DeliveryResult | ((notification: Notification) => DeliveryResult);

export interface RecordingChannelOptions {
  /** Por omisión, `{ outcome: 'sent' }`. */
  readonly respond?: RecordingReply;
}

/**
 * Un canal de entrega que no entrega: anota cada aviso y contesta `respond`.
 *
 * ```ts
 * const email = new RecordingChannel('email');
 * const notifier = new Notifier({ ..., channels: [email] });
 * await notifier.notify({ ... });
 * expect(email.sentTo('user-7').map((n) => n.type)).toEqual(['comments.new']);
 * ```
 */
export class RecordingChannel implements DeliveryChannel {
  readonly id: string;
  readonly #respond: RecordingReply;
  readonly #received: Notification[] = [];

  constructor(id: string, options: RecordingChannelOptions = {}) {
    this.id = id;
    this.#respond = options.respond ?? { outcome: 'sent' };
  }

  /** Todo lo que recibió, en el orden en que llegó. */
  get received(): readonly Notification[] {
    return [...this.#received];
  }

  /** Lo que recibió para esa persona y, si se pide, de ese tipo. */
  sentTo(recipientId: string, options: { type?: string } = {}): Notification[] {
    return this.#received.filter(
      (notification) =>
        notification.recipientId === recipientId && (options.type === undefined || notification.type === options.type),
    );
  }

  /** Olvida lo recibido, para empezar otra parte del test. */
  clear(): void {
    this.#received.length = 0;
  }

  async send(notification: Notification): Promise<DeliveryResult> {
    this.#received.push(notification);
    const respond = this.#respond;
    return typeof respond === 'function' ? respond(notification) : respond;
  }
}
