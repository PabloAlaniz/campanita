import { describe, expect, it } from 'vitest';
import {
  MemoryPreferenceStore,
  MemoryStore,
  Notifier,
  parseCatalog,
  parsePolicy,
  RecordingChannel,
} from '../src/index.js';

const policy = parsePolicy({
  activity: { inapp: { default: true, locked: true }, email: { default: true } },
});
const catalog = parseCatalog(
  {
    'comments.new': { category: 'activity', title: '{author} comentó' },
    'likes.new': { category: 'activity', title: 'A {author} le gustó' },
  },
  policy,
);

function notifier(channel: RecordingChannel, preferences = new MemoryPreferenceStore()): Notifier {
  return new Notifier({ policy, catalog, store: new MemoryStore(), preferences, channels: [channel] });
}

describe('el canal grabador', () => {
  it('anota lo que recibe y filtra por persona y tipo', async () => {
    const email = new RecordingChannel('email');
    const n = notifier(email);
    await n.notify({ type: 'comments.new', recipient_id: 'ana', payload: { author: 'Beto' } });
    await n.notify({ type: 'likes.new', recipient_id: 'ana', payload: { author: 'Carla' } });
    await n.notify({ type: 'comments.new', recipient_id: 'beto', payload: { author: 'Ana' } });
    expect(email.id).toBe('email');
    expect(email.received.map((x) => x.title)).toEqual(['Beto comentó', 'A Carla le gustó', 'Ana comentó']);
    expect(email.sentTo('ana').map((x) => x.type)).toEqual(['comments.new', 'likes.new']);
    expect(email.sentTo('ana', { type: 'likes.new' }).map((x) => x.title)).toEqual(['A Carla le gustó']);
    expect(email.sentTo('carla')).toEqual([]);
    email.clear();
    expect(email.received).toEqual([]);
  });

  it('pasa por las reglas de verdad', async () => {
    const email = new RecordingChannel('email');
    const preferences = new MemoryPreferenceStore();
    const n = notifier(email, preferences);
    await preferences.saveChanges('ana', [{ category: 'activity', channel: 'email', enabled: false }]);
    await n.notify({ type: 'comments.new', recipient_id: 'ana', payload: { author: 'Beto' } });
    expect(email.received).toEqual([]);
    await preferences.saveChanges('ana', [{ category: 'activity', channel: 'email', enabled: null }]);
    const event = { type: 'comments.new', recipient_id: 'ana', payload: { author: 'Beto' }, dedupe_key: 'k' };
    await n.notify(event);
    await n.notify(event);
    expect(email.sentTo('ana')).toHaveLength(1);
  });

  it('contesta lo que se le pide', async () => {
    const fijo = new RecordingChannel('email', { respond: { outcome: 'failed', error: 'caído' } });
    const result = await notifier(fijo).notify({ type: 'comments.new', recipient_id: 'ana', payload: { author: 'Beto' } });
    expect(result.deliveries.get('email')).toEqual({ outcome: 'failed', error: 'caído' });

    const segun = new RecordingChannel('email', {
      respond: (x) => ({ outcome: x.recipientId === 'beto' ? 'expired' : 'sent' }),
    });
    const n = notifier(segun);
    const a = await n.notify({ type: 'comments.new', recipient_id: 'ana', payload: { author: 'Beto' } });
    const b = await n.notify({ type: 'comments.new', recipient_id: 'beto', payload: { author: 'Ana' } });
    expect([a.deliveries.get('email')?.outcome, b.deliveries.get('email')?.outcome]).toEqual(['sent', 'expired']);
  });
});
