"""El catálogo de tipos y el armado del aviso.

Quien emite manda `type` y `payload`, y no sabe nada de categorías ni de textos:
eso lo decide el catálogo, en un solo lugar.
"""

from __future__ import annotations

import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType
from typing import Literal, Protocol, final

from ._policy import Policy
from ._templates import Parsed, parse_template, render_parsed
from ._types import INBOX, EventRejected, InvalidCatalog, InvalidTemplate, TemplateError

_TYPE_ID = re.compile(r"[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*")
_MAX_TYPE_ID = 128
_ENTRY_KEYS = frozenset(
    {"category", "title", "body", "audience", "ttl_seconds", "default_locale", "channels"}
)
_VARIANT_KEYS = frozenset({"title", "body"})
_LOCALE = re.compile(r"[A-Za-z0-9-]{1,35}")
_MAX_TTL = 2**31 - 1
_AUDIENCES = frozenset({"person", "group"})
_OPTIONAL_TEXT = ("action_url", "scope", "dedupe_key")
_EVENT_KEYS = frozenset({"type", "recipient_id", "payload", *_OPTIONAL_TEXT})
#: Lo que cuenta como espacio para decidir si un título está vacío. Es una
#: lista fija a propósito: "espacio" no significa lo mismo en cada lenguaje.
_BLANK = " \t\n\r"


class _HasTexts(Protocol):
    """Lo que `render_for_channel` usa de un aviso guardado."""

    @property
    def type(self) -> str: ...
    @property
    def title(self) -> str: ...
    @property
    def body(self) -> str | None: ...
    @property
    def payload(self) -> Mapping[str, object]: ...
    @property
    def locale(self) -> str | None: ...


#: A quién le habla un tipo de aviso.
Audience = Literal["person", "group"]

#: Un texto del catálogo: una plantilla, o un objeto de idioma a plantilla.
Text = str | Mapping[str, str]

#: Las plantillas ya revisadas de un texto, por idioma (`None` si no es traducido).
_Compiled = dict[str | None, Parsed]


@dataclass(frozen=True, slots=True)
class _Templates:
    title: _Compiled
    body: _Compiled | None
    #: Canal → `title`/`body` → plantillas.
    channels: dict[str, dict[str, _Compiled]]


@dataclass(frozen=True, slots=True)
class TypeSpec:
    """Un tipo de aviso: a qué categoría pertenece y cómo se redacta."""

    category: str
    title: Text
    body: Text | None = None
    #: `person` le habla a una persona; `group`, a un grupo: sale una sola vez,
    #: por los canales del grupo, y a los miembros les queda una copia.
    audience: Audience = "person"
    #: Cuántos segundos vive un aviso de este tipo en la bandeja. `None`: no vence.
    ttl_seconds: int | None = None
    #: El idioma que vale cuando quien recibe no habla ninguno de los del tipo.
    #: Sólo lo tienen los tipos traducidos.
    default_locale: str | None = None
    #: El texto propio de cada canal: canal → `title`/`body` → texto.
    channels: Mapping[str, Mapping[str, Text]] | None = None


@dataclass(frozen=True, slots=True)
class Draft:
    """Un aviso armado y validado, antes de guardarse.

    No tiene `id` ni fecha: los pone quien guarda.
    """

    recipient_id: str
    type: str
    category: str
    title: str
    body: str | None
    action_url: str | None
    payload: Mapping[str, object]
    scope: str | None
    dedupe_key: str | None
    #: El idioma en que se redactó, o `None` si el tipo no es traducido.
    locale: str | None = None


@final
class Catalog(Mapping[str, TypeSpec]):
    """Un catálogo ya validado contra una política. Se construye con `parse_catalog`."""

    __slots__ = ("_parsed", "_types")

    def __init__(
        self,
        types: Mapping[str, TypeSpec],
        parsed: Mapping[str, _Templates],
        /,
        *,
        _validated: bool = False,
    ) -> None:
        if not _validated:
            raise TypeError("Catalog no se construye a mano: usá parse_catalog()")
        self._types: Mapping[str, TypeSpec] = MappingProxyType(dict(types))
        self._parsed = dict(parsed)

    def __getitem__(self, type_id: str) -> TypeSpec:
        return self._types[type_id]

    def __iter__(self) -> Iterator[str]:
        return iter(self._types)

    def __len__(self) -> int:
        return len(self._types)

    def __repr__(self) -> str:
        return f"Catalog({dict(self._types)!r})"

    def _templates(self, type_id: str) -> _Templates:
        return self._parsed[type_id]


def parse_catalog(raw: object, policy: Policy) -> Catalog:
    """Valida un catálogo con forma de JSON contra `policy`.

    Lanza `InvalidCatalog` con la ubicación del primer problema.
    """
    if not isinstance(raw, Mapping):
        raise InvalidCatalog("el catálogo tiene que ser un objeto de tipos")

    types: dict[str, TypeSpec] = {}
    parsed: dict[str, _Templates] = {}
    for type_id, entry in raw.items():
        if not isinstance(type_id, str) or len(type_id) > _MAX_TYPE_ID or not _TYPE_ID.fullmatch(type_id):
            raise InvalidCatalog(f"tipo {type_id!r}: no es un identificador de tipo")
        if not isinstance(entry, Mapping):
            raise InvalidCatalog(f"{type_id}: tiene que ser un objeto")
        extra = sorted(str(key) for key in entry.keys() - _ENTRY_KEYS)
        if extra:
            raise InvalidCatalog(f"{type_id}: clave desconocida `{extra[0]}`")

        category = entry.get("category")
        if not isinstance(category, str) or category not in policy:
            raise InvalidCatalog(f"{type_id}: `category` tiene que ser una categoría de la política")
        if "title" not in entry:
            raise InvalidCatalog(f"{type_id}: falta `title`")

        audience = entry.get("audience", "person")
        if not isinstance(audience, str) or audience not in _AUDIENCES:
            raise InvalidCatalog(f"{type_id}: `audience` tiene que ser `person` o `group`")

        ttl = entry.get("ttl_seconds")
        if "ttl_seconds" in entry and (
            isinstance(ttl, bool) or not isinstance(ttl, int) or not 1 <= ttl <= _MAX_TTL
        ):
            raise InvalidCatalog(f"{type_id}: `ttl_seconds` tiene que ser un entero de 1 a {_MAX_TTL}")

        channels = _check_channels(type_id, entry, policy[category])
        # Todos los textos de la entrada, para revisar los idiomas juntos.
        texts: list[tuple[str, object, bool]] = [("title", entry["title"], True)]
        if "body" in entry:
            texts.append(("body", entry["body"], False))
        for channel, variant in channels.items():
            for key in ("title", "body"):
                if key in variant:
                    texts.append((f"channels.{channel}.{key}", variant[key], key == "title"))
        locales = _check_locales(type_id, entry, texts)
        compiled = {where: _compile(type_id, where, text, title, locales) for where, text, title in texts}

        types[type_id] = TypeSpec(
            category=category,
            title=_freeze(entry["title"]),
            body=_freeze(entry["body"]) if "body" in entry else None,
            audience="group" if audience == "group" else "person",
            ttl_seconds=ttl,
            default_locale=entry.get("default_locale"),
            channels=MappingProxyType(
                {
                    channel: MappingProxyType({key: _freeze(text) for key, text in variant.items()})
                    for channel, variant in channels.items()
                }
            )
            if "channels" in entry
            else None,
        )
        parsed[type_id] = _Templates(
            title=compiled["title"],
            body=compiled.get("body"),
            channels={
                channel: {key: compiled[f"channels.{channel}.{key}"] for key in variant}
                for channel, variant in channels.items()
            },
        )

    return Catalog(types, parsed, _validated=True)


def _check_channels(
    type_id: str, entry: Mapping[str, object], cells: Mapping[str, object]
) -> dict[str, Mapping[str, object]]:
    if "channels" not in entry:
        return {}
    channels = entry["channels"]
    if not isinstance(channels, Mapping):
        raise InvalidCatalog(f"{type_id}: `channels` tiene que ser un objeto de canales")
    out: dict[str, Mapping[str, object]] = {}
    for channel, variant in channels.items():
        if channel == INBOX or channel not in cells:
            raise InvalidCatalog(f"{type_id}: `channels.{channel}` no es un canal de entrega de la categoría")
        if not isinstance(variant, Mapping) or not variant or variant.keys() - _VARIANT_KEYS:
            raise InvalidCatalog(f"{type_id}: `channels.{channel}` tiene que tener `title`, `body` o los dos")
        out[str(channel)] = variant
    return out


def _check_locales(
    type_id: str, entry: Mapping[str, object], texts: Sequence[tuple[str, object, bool]]
) -> frozenset[str] | None:
    """Los idiomas de una entrada traducida, o `None` si no es traducida."""
    translated = any(isinstance(text, Mapping) for _, text, _ in texts)
    if not translated:
        if "default_locale" in entry:
            raise InvalidCatalog(f"{type_id}: `default_locale` es sólo para un tipo traducido")
        return None
    default = entry.get("default_locale")
    if not isinstance(default, str) or not _LOCALE.fullmatch(default):
        raise InvalidCatalog(f"{type_id}: un tipo traducido necesita `default_locale`, un idioma")
    first = entry["title"]
    if not isinstance(first, Mapping):
        raise InvalidCatalog(f"{type_id}: si un texto está traducido, todos lo están")
    locales = frozenset(first)
    for where, text, _ in texts:
        if not isinstance(text, Mapping):
            raise InvalidCatalog(f"{type_id}: `{where}` tiene que estar traducido, como el resto")
        if frozenset(text) != locales:
            raise InvalidCatalog(f"{type_id}: `{where}` tiene que tener los mismos idiomas que `title`")
    for locale in locales:
        if not isinstance(locale, str) or not _LOCALE.fullmatch(locale):
            raise InvalidCatalog(f"{type_id}: idioma {locale!r}: letras, dígitos y guiones, hasta 35")
    if default not in locales:
        raise InvalidCatalog(f"{type_id}: `default_locale` tiene que ser uno de los idiomas de los textos")
    return locales


def _compile(
    type_id: str, where: str, text: object, title: bool, locales: frozenset[str] | None
) -> _Compiled:
    by_locale: dict[str | None, object] = {None: text} if locales is None else dict(text)  # type: ignore[call-overload]
    out: _Compiled = {}
    for locale, template in by_locale.items():
        try:
            parts = parse_template(template)
        except InvalidTemplate as error:
            raise InvalidCatalog(f"{type_id}: `{where}`: {error}") from error
        if title and not parts:
            raise InvalidCatalog(f"{type_id}: `{where}` no puede ser vacío")
        out[locale] = parts
    return out


def _freeze(text: object) -> Text:
    if isinstance(text, Mapping):
        return MappingProxyType({str(k): str(v) for k, v in text.items()})
    assert isinstance(text, str)
    return text


def _pick(compiled: _Compiled, locale: str | None, default: str | None) -> Parsed:
    if None in compiled:
        return compiled[None]
    return compiled[locale] if locale in compiled else compiled[default]


def build_notification(catalog: Catalog, event: Mapping[str, object], locales: Sequence[str] = ()) -> Draft:
    """Arma el aviso de un evento, o lanza `EventRejected`.

    `locales` son los idiomas de quien recibe, en orden de preferencia: el
    aviso se redacta en el primero que el tipo tiene, o en su `default_locale`.
    El orden de las revisiones es el del spec: el tipo, los campos conocidos,
    los desconocidos, el título, el cuerpo y los textos de cada canal.
    """
    type_id = event.get("type")
    if not isinstance(type_id, str) or type_id not in catalog:
        raise EventRejected("unknown_type", type_id if isinstance(type_id, str) else None)

    recipient_id = event.get("recipient_id")
    if not isinstance(recipient_id, str) or not recipient_id:
        raise EventRejected("invalid_field", "recipient_id")
    payload = event.get("payload", {}) if "payload" in event else {}
    if not isinstance(payload, Mapping):
        raise EventRejected("invalid_field", "payload")
    optional: dict[str, str | None] = {}
    for name in _OPTIONAL_TEXT:
        value = event.get(name)
        if value is not None and (not isinstance(value, str) or not value):
            raise EventRejected("invalid_field", name)
        optional[name] = value
    # Un campo que no existe se rechaza: `dedup_key` mal escrito no puede
    # perderse en silencio y dejar pasar duplicados.
    unknown = sorted(str(key) for key in event.keys() - _EVENT_KEYS)
    if unknown:
        raise EventRejected("invalid_field", unknown[0])

    spec = catalog[type_id]
    templates = catalog._templates(type_id)
    locale: str | None = None
    if spec.default_locale is not None:
        # Se compara exacto: el spec no negocia etiquetas.
        locale = next((x for x in locales if x in templates.title), spec.default_locale)
    try:
        title = render_parsed(_pick(templates.title, locale, spec.default_locale), payload)
        if not title.strip(_BLANK):
            raise EventRejected("empty_title", None)
        body = None
        if templates.body is not None:
            body = render_parsed(_pick(templates.body, locale, spec.default_locale), payload)
        # Los textos de cada canal sólo se revisan: así un evento que no alcanza
        # para un canal se rechaza al avisar y no al entregar.
        for channel in sorted(templates.channels):
            for key in ("title", "body"):
                if key in templates.channels[channel]:
                    render_parsed(
                        _pick(templates.channels[channel][key], locale, spec.default_locale), payload
                    )
    except TemplateError as error:
        raise EventRejected(error.reason, error.name) from error

    return Draft(
        recipient_id=recipient_id,
        type=type_id,
        category=spec.category,
        title=title,
        body=body,
        action_url=optional["action_url"],
        # Una copia: cambiar el evento después no cambia el aviso.
        payload=dict(payload),
        scope=optional["scope"],
        dedupe_key=optional["dedupe_key"],
        locale=locale,
    )


def render_for_channel(catalog: Catalog, notification: _HasTexts, channel: str) -> tuple[str, str | None]:
    """El título y el cuerpo que recibe `channel` para un aviso guardado.

    Si el tipo le da a ese canal un texto propio, se redacta con el payload
    guardado, en el idioma del aviso. Lo que el canal no redefine, o lo que ya
    no se puede redactar, es el texto de la bandeja: una entrega nunca falla por
    un texto.
    """
    own = (notification.title, notification.body)
    if notification.type not in catalog:
        return own
    templates = catalog._templates(notification.type)
    variant = templates.channels.get(channel)
    if variant is None:
        return own
    default = catalog[notification.type].default_locale
    try:
        title = (
            render_parsed(_pick(variant["title"], notification.locale, default), notification.payload)
            if "title" in variant
            else notification.title
        )
        body = (
            render_parsed(_pick(variant["body"], notification.locale, default), notification.payload)
            if "body" in variant
            else notification.body
        )
    except TemplateError:
        return own
    return title, body
