/**
 * El catálogo de tipos y el armado del aviso.
 *
 * Quien emite manda `type` y `payload`, y no sabe nada de categorías ni de
 * textos: eso lo decide el catálogo, en un solo lugar.
 */
import { parseTemplate, renderParsed, type Parsed } from './templates.js';
import {
  EventRejectedError,
  INBOX,
  InvalidCatalogError,
  InvalidTemplateError,
  TemplateError,
  type Catalog,
  type Draft,
  type Policy,
  type Text,
  type TypeSpec,
} from './types.js';

const TYPE_ID = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/;
const MAX_TYPE_ID = 128;
const ENTRY_KEYS = new Set(['category', 'title', 'body', 'audience', 'ttl_seconds', 'default_locale', 'channels']);
const VARIANT_KEYS = new Set(['title', 'body']);
const LOCALE = /^[A-Za-z0-9-]{1,35}$/;
const MAX_TTL = 2 ** 31 - 1;
const OPTIONAL_TEXT = ['action_url', 'scope', 'dedupe_key'] as const;
const EVENT_KEYS = new Set<string>(['type', 'recipient_id', 'payload', ...OPTIONAL_TEXT]);
/**
 * Lo que cuenta como espacio para decidir si un título está vacío. Es una lista
 * fija a propósito: "espacio" no significa lo mismo en cada lenguaje.
 */
const NOT_BLANK = /[^ \t\n\r]/;

/** Las plantillas ya revisadas de un texto, por idioma (`''` si no es traducido). */
type Compiled = Map<string, Parsed>;
const UNTRANSLATED = '';

interface Templates {
  readonly title: Compiled;
  readonly body: Compiled | null;
  /** Canal → `title`/`body` → plantillas. */
  readonly channels: Map<string, Map<string, Compiled>>;
}

/** Las plantillas ya separadas de cada catálogo, para no separarlas en cada aviso. */
const templates = new WeakMap<Catalog, Map<string, Templates>>();

/**
 * Valida un catálogo con forma de JSON contra `policy`.
 *
 * Lanza `InvalidCatalogError` con la ubicación del primer problema.
 */
export function parseCatalog(raw: unknown, policy: Policy): Catalog {
  if (!isObject(raw)) {
    throw new InvalidCatalogError('el catálogo tiene que ser un objeto de tipos');
  }

  const types: Record<string, TypeSpec> = Object.create(null);
  const parsed = new Map<string, Templates>();
  for (const typeId of Object.keys(raw)) {
    if (typeId.length > MAX_TYPE_ID || !TYPE_ID.test(typeId)) {
      throw new InvalidCatalogError(`tipo ${JSON.stringify(typeId)}: no es un identificador de tipo`);
    }
    const entry = raw[typeId];
    if (!isObject(entry)) {
      throw new InvalidCatalogError(`${typeId}: tiene que ser un objeto`);
    }
    const extra = Object.keys(entry)
      .filter((key) => !ENTRY_KEYS.has(key))
      .sort();
    if (extra[0] !== undefined) {
      throw new InvalidCatalogError(`${typeId}: clave desconocida \`${extra[0]}\``);
    }

    const category = own(entry, 'category');
    if (typeof category !== 'string' || !Object.hasOwn(policy, category)) {
      throw new InvalidCatalogError(`${typeId}: \`category\` tiene que ser una categoría de la política`);
    }
    if (!Object.hasOwn(entry, 'title')) {
      throw new InvalidCatalogError(`${typeId}: falta \`title\``);
    }

    const audience = Object.hasOwn(entry, 'audience') ? entry['audience'] : 'person';
    if (audience !== 'person' && audience !== 'group') {
      throw new InvalidCatalogError(`${typeId}: \`audience\` tiene que ser \`person\` o \`group\``);
    }

    const hasTtl = Object.hasOwn(entry, 'ttl_seconds');
    const ttl = hasTtl ? entry['ttl_seconds'] : null;
    if (hasTtl && !(typeof ttl === 'number' && Number.isInteger(ttl) && ttl >= 1 && ttl <= MAX_TTL)) {
      throw new InvalidCatalogError(`${typeId}: \`ttl_seconds\` tiene que ser un entero de 1 a ${MAX_TTL}`);
    }

    const channels = checkChannels(typeId, entry, policy[category]!);
    // Todos los textos de la entrada, para revisar los idiomas juntos.
    const texts: [where: string, text: unknown, title: boolean][] = [['title', entry['title'], true]];
    if (Object.hasOwn(entry, 'body')) texts.push(['body', entry['body'], false]);
    for (const [channel, variant] of channels) {
      for (const key of ['title', 'body']) {
        if (Object.hasOwn(variant, key)) texts.push([`channels.${channel}.${key}`, variant[key], key === 'title']);
      }
    }
    const locales = checkLocales(typeId, entry, texts);
    const compiled = new Map(texts.map(([where, text, title]) => [where, compile(typeId, where, text, title, locales)]));

    const channelTexts: Record<string, Record<string, Text>> = Object.create(null);
    const channelTemplates = new Map<string, Map<string, Compiled>>();
    for (const [channel, variant] of channels) {
      const row: Record<string, Text> = Object.create(null);
      const parts = new Map<string, Compiled>();
      for (const key of Object.keys(variant)) {
        row[key] = freeze(variant[key]);
        parts.set(key, compiled.get(`channels.${channel}.${key}`)!);
      }
      channelTexts[channel] = Object.freeze(row);
      channelTemplates.set(channel, parts);
    }

    types[typeId] = Object.freeze({
      category,
      title: freeze(entry['title']),
      body: Object.hasOwn(entry, 'body') ? freeze(entry['body']) : null,
      audience,
      ttlSeconds: ttl as number | null,
      defaultLocale: locales === null ? null : (entry['default_locale'] as string),
      channels: Object.hasOwn(entry, 'channels') ? Object.freeze(channelTexts) : null,
    });
    parsed.set(typeId, {
      title: compiled.get('title')!,
      body: compiled.get('body') ?? null,
      channels: channelTemplates,
    });
  }

  const catalog = Object.freeze(types) as Catalog;
  templates.set(catalog, parsed);
  return catalog;
}

function checkChannels(
  typeId: string,
  entry: Record<string, unknown>,
  cells: Readonly<Record<string, unknown>>,
): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!Object.hasOwn(entry, 'channels')) return out;
  const channels = entry['channels'];
  if (!isObject(channels)) {
    throw new InvalidCatalogError(`${typeId}: \`channels\` tiene que ser un objeto de canales`);
  }
  for (const channel of Object.keys(channels)) {
    if (channel === INBOX || !Object.hasOwn(cells, channel)) {
      throw new InvalidCatalogError(`${typeId}: \`channels.${channel}\` no es un canal de entrega de la categoría`);
    }
    const variant = channels[channel];
    if (!isObject(variant) || Object.keys(variant).length === 0 || Object.keys(variant).some((k) => !VARIANT_KEYS.has(k))) {
      throw new InvalidCatalogError(`${typeId}: \`channels.${channel}\` tiene que tener \`title\`, \`body\` o los dos`);
    }
    out.set(channel, variant);
  }
  return out;
}

/** Los idiomas de una entrada traducida, o `null` si no es traducida. */
function checkLocales(
  typeId: string,
  entry: Record<string, unknown>,
  texts: readonly [string, unknown, boolean][],
): Set<string> | null {
  const translated = texts.some(([, text]) => isObject(text));
  if (!translated) {
    if (Object.hasOwn(entry, 'default_locale')) {
      throw new InvalidCatalogError(`${typeId}: \`default_locale\` es sólo para un tipo traducido`);
    }
    return null;
  }
  const fallback = own(entry, 'default_locale');
  if (typeof fallback !== 'string' || !LOCALE.test(fallback)) {
    throw new InvalidCatalogError(`${typeId}: un tipo traducido necesita \`default_locale\`, un idioma`);
  }
  const first = entry['title'];
  if (!isObject(first)) {
    throw new InvalidCatalogError(`${typeId}: si un texto está traducido, todos lo están`);
  }
  const locales = new Set(Object.keys(first));
  for (const [where, text] of texts) {
    if (!isObject(text)) {
      throw new InvalidCatalogError(`${typeId}: \`${where}\` tiene que estar traducido, como el resto`);
    }
    const keys = Object.keys(text);
    if (keys.length !== locales.size || keys.some((k) => !locales.has(k))) {
      throw new InvalidCatalogError(`${typeId}: \`${where}\` tiene que tener los mismos idiomas que \`title\``);
    }
  }
  for (const locale of locales) {
    if (!LOCALE.test(locale)) {
      throw new InvalidCatalogError(`${typeId}: idioma ${JSON.stringify(locale)}: letras, dígitos y guiones, hasta 35`);
    }
  }
  if (!locales.has(fallback)) {
    throw new InvalidCatalogError(`${typeId}: \`default_locale\` tiene que ser uno de los idiomas de los textos`);
  }
  return locales;
}

function compile(typeId: string, where: string, text: unknown, title: boolean, locales: Set<string> | null): Compiled {
  const byLocale: [string, unknown][] =
    locales === null ? [[UNTRANSLATED, text]] : Object.entries(text as Record<string, unknown>);
  const out: Compiled = new Map();
  for (const [locale, template] of byLocale) {
    let parts: Parsed;
    try {
      parts = parseTemplate(template);
    } catch (error) {
      if (error instanceof InvalidTemplateError) throw new InvalidCatalogError(`${typeId}: \`${where}\`: ${error.message}`);
      throw error;
    }
    if (title && parts.length === 0) throw new InvalidCatalogError(`${typeId}: \`${where}\` no puede ser vacío`);
    out.set(locale, parts);
  }
  return out;
}

function freeze(text: unknown): Text {
  if (isObject(text)) return Object.freeze(Object.assign(Object.create(null), text) as Record<string, string>);
  return text as string;
}

function pick(compiled: Compiled, locale: string | null, fallback: string | null): Parsed {
  if (compiled.has(UNTRANSLATED)) return compiled.get(UNTRANSLATED)!;
  return compiled.get(locale !== null && compiled.has(locale) ? locale : fallback!)!;
}

function templatesOf(catalog: Catalog): Map<string, Templates> {
  const found = templates.get(catalog);
  if (found === undefined) throw new TypeError('el catálogo no salió de parseCatalog()');
  return found;
}

/**
 * Arma el aviso de un evento, o lanza `EventRejectedError`.
 *
 * `locales` son los idiomas de quien recibe, en orden de preferencia: el aviso
 * se redacta en el primero que el tipo tiene, o en su `defaultLocale`. El orden
 * de las revisiones es el del spec: el tipo, los campos conocidos, los
 * desconocidos, el título, el cuerpo y los textos de cada canal.
 */
export function buildNotification(
  catalog: Catalog,
  event: Readonly<Record<string, unknown>>,
  locales: readonly string[] = [],
): Draft {
  const typeId = own(event, 'type');
  const spec = typeof typeId === 'string' ? own(catalog, typeId) : undefined;
  if (typeof typeId !== 'string' || spec === undefined) {
    throw new EventRejectedError('unknown_type', typeof typeId === 'string' ? typeId : null);
  }

  const recipientId = own(event, 'recipient_id');
  if (typeof recipientId !== 'string' || recipientId === '') {
    throw new EventRejectedError('invalid_field', 'recipient_id');
  }
  const payload = Object.hasOwn(event, 'payload') ? event['payload'] : {};
  if (!isObject(payload)) {
    throw new EventRejectedError('invalid_field', 'payload');
  }
  const optional: Record<string, string | null> = {};
  for (const name of OPTIONAL_TEXT) {
    const value = own(event, name) ?? null;
    if (value !== null && (typeof value !== 'string' || value === '')) {
      throw new EventRejectedError('invalid_field', name);
    }
    optional[name] = value;
  }
  // Un campo que no existe se rechaza: `dedup_key` mal escrito no puede
  // perderse en silencio y dejar pasar duplicados.
  const unknown = Object.keys(event)
    .filter((key) => !EVENT_KEYS.has(key))
    .sort(byCodePoint);
  if (unknown[0] !== undefined) {
    throw new EventRejectedError('invalid_field', unknown[0]);
  }

  const parts = templatesOf(catalog).get(typeId)!;
  const fallback = spec.defaultLocale;
  // Se compara exacto: el spec no negocia etiquetas.
  const locale = fallback === null ? null : (locales.find((x) => parts.title.has(x)) ?? fallback);
  let title: string;
  let body: string | null;
  try {
    title = renderParsed(pick(parts.title, locale, fallback), payload);
    if (!NOT_BLANK.test(title)) throw new EventRejectedError('empty_title', null);
    body = parts.body === null ? null : renderParsed(pick(parts.body, locale, fallback), payload);
    // Los textos de cada canal sólo se revisan: así un evento que no alcanza
    // para un canal se rechaza al avisar y no al entregar.
    for (const channel of [...parts.channels.keys()].sort(byCodePoint)) {
      const variant = parts.channels.get(channel)!;
      for (const key of ['title', 'body']) {
        const text = variant.get(key);
        if (text !== undefined) renderParsed(pick(text, locale, fallback), payload);
      }
    }
  } catch (error) {
    if (error instanceof TemplateError) throw new EventRejectedError(error.reason, error.variable);
    throw error;
  }

  return {
    recipientId,
    type: typeId,
    category: spec.category,
    title,
    body,
    actionUrl: optional['action_url'] ?? null,
    // Una copia: cambiar el evento después no cambia el aviso.
    payload: { ...payload },
    scope: optional['scope'] ?? null,
    dedupeKey: optional['dedupe_key'] ?? null,
    locale,
  };
}

/**
 * El título y el cuerpo que recibe `channel` para un aviso guardado.
 *
 * Si el tipo le da a ese canal un texto propio, se redacta con el payload
 * guardado, en el idioma del aviso. Lo que el canal no redefine, o lo que ya no
 * se puede redactar, es el texto de la bandeja: una entrega nunca falla por un
 * texto.
 */
export function renderForChannel(
  catalog: Catalog,
  notification: Pick<Draft, 'type' | 'title' | 'body' | 'payload' | 'locale'>,
  channel: string,
): { title: string; body: string | null } {
  const own_ = { title: notification.title, body: notification.body };
  const spec = own(catalog, notification.type);
  if (spec === undefined) return own_;
  const variant = templatesOf(catalog).get(notification.type)!.channels.get(channel);
  if (variant === undefined) return own_;
  const locale = notification.locale ?? null;
  try {
    const title = variant.get('title');
    const body = variant.get('body');
    return {
      title:
        title === undefined ? notification.title : renderParsed(pick(title, locale, spec.defaultLocale), notification.payload),
      body: body === undefined ? notification.body : renderParsed(pick(body, locale, spec.defaultLocale), notification.payload),
    };
  } catch (error) {
    if (error instanceof TemplateError) return own_;
    throw error;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own<T>(object: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/** Orden por punto de código Unicode, como pide el spec. */
function byCodePoint(a: string, b: string): number {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  for (;;) {
    const x = left.next();
    const y = right.next();
    if (x.done || y.done) return (x.done ? 0 : 1) - (y.done ? 0 : 1);
    const diff = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
    if (diff !== 0) return diff;
  }
}
