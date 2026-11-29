"""El recorrido completo: armar el aviso, guardarlo y entregarlo."""

from __future__ import annotations

import inspect
import re
import uuid
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta

from ._catalog import Catalog, Draft, build_notification, render_for_channel
from ._channels import resolve_channels
from ._inbox import AddResult, Notification, check_limit
from ._policy import Policy
from ._quiet import is_quiet, local_minute
from ._types import INBOX, EventRejected
from .ports import (
    DeliveryChannel,
    DeliveryEntry,
    DeliveryLogStore,
    DeliveryResult,
    InboxSignal,
    NotificationStore,
    PreferenceStore,
    QuietHoursStore,
)

_ID = re.compile(r"[a-z][a-z0-9_-]{0,63}")
_OUTCOMES = frozenset({"sent", "expired", "failed", "skipped"})


class InvalidChannels(ValueError):
    """Los canales configurados no cumplen el spec. Se detecta al armar el `Notifier`."""


@dataclass(frozen=True, slots=True)
class NotifyResult:
    notification: Notification
    #: `False` cuando la clave ya existía: no se guardó nada nuevo ni se entregó.
    created: bool
    #: Las copias de un aviso de grupo, una por miembro y en su orden. `created`
    #: es `False` cuando el miembro ya tenía un aviso con esa clave.
    copies: Sequence[AddResult]
    #: Qué pasó en cada canal por el que el aviso iba a salir, en orden. Incluye
    #: los que no se intentaron por no molestar (`silenced`).
    deliveries: Mapping[str, DeliveryResult]
    #: `True` cuando se le pasó el aviso a `dispatch` en lugar de entregarlo.
    dispatched: bool = False


@dataclass(frozen=True, slots=True)
class RetryResult:
    """Lo que pasó con un reintento de `Notifier.retry_due`."""

    notification_id: str
    channel: str
    result: DeliveryResult
    #: `False` cuando el canal no se llamó: el aviso ya no estaba, el canal ya
    #: no correspondía o la persona estaba en no molestar.
    attempted: bool


class Notifier:
    """Junta la política, el catálogo, los almacenes y los canales de una instalación.

    Es lo único que hace falta para avisar: `await notifier.notify(evento)`.
    """

    def __init__(
        self,
        *,
        policy: Policy,
        catalog: Catalog,
        store: NotificationStore,
        preferences: PreferenceStore,
        channels: Iterable[DeliveryChannel] = (),
        available: Callable[[str, str | None], Iterable[str] | Awaitable[Iterable[str]]] | None = None,
        quiet_hours: QuietHoursStore | None = None,
        local_minute: Callable[[str, datetime], int | None] = local_minute,
        new_id: Callable[[], str] = lambda: str(uuid.uuid4()),
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
        delivery_log: DeliveryLogStore | None = None,
        retry_delays_ms: Sequence[int] = (),
        dispatch: Callable[[Notification], Awaitable[object] | object] | None = None,
        locales: Callable[[str, str | None], Sequence[str] | Awaitable[Sequence[str]]] | None = None,
        signal: InboxSignal | None = None,
    ) -> None:
        self._policy = policy
        self._catalog = catalog
        self._store = store
        self._preferences = preferences
        self._channels = check_channels(channels)
        #: Qué canales tiene cada destinatario (y ámbito). Sin función, todos los
        #: configurados. Un canal que devuelve pero no está configurado no cuenta.
        self._available = available
        #: Sin almacén de horarios, nadie está en no molestar.
        self._quiet_hours = quiet_hours
        #: De una zona horaria y un instante al minuto local. Se puede reemplazar
        #: si la base de zonas de la plataforma no alcanza.
        self._local_minute = local_minute
        self._new_id = new_id
        self._clock = clock
        #: Sin registro no se anota nada; sin esperas, lo que falla no se reintenta.
        self._log = delivery_log
        delays = tuple(retry_delays_ms)
        if any(isinstance(d, bool) or not isinstance(d, int) or d < 1 for d in delays):
            raise ValueError("cada espera tiene que ser un entero de milisegundos mayor que cero")
        if delays and delivery_log is None:
            raise ValueError("para reintentar hace falta un registro de entregas (`delivery_log`)")
        self._delays = delays
        #: Con despacho, `notify` guarda y le pasa el aviso: la entrega es de quien integra.
        self._dispatch = dispatch
        #: Los idiomas de cada destinatario, en orden. Sin función, ninguno: vale
        #: el idioma por defecto de cada tipo.
        self._locales = locales
        #: Con señal, cada aviso nuevo le avisa a quien escucha esa bandeja.
        self._signal = signal

    async def notify(
        self,
        event: Mapping[str, object],
        *,
        id: str | None = None,
        created_at: datetime | None = None,
        members: Sequence[Mapping[str, object]] | None = None,
    ) -> NotifyResult:
        """Arma el aviso del evento, lo guarda y lo entrega.

        `members` sólo vale para un tipo de audiencia `group`: a cada uno,
        `{"recipient_id": ..., "id": ...}`, le queda una copia en su bandeja con
        ese `id`. Las copias no se entregan: el aviso sale una vez, para el grupo.

        Lanza `EventRejected` si el evento o los miembros no sirven (y entonces
        no se guardó nada) y `StoreError` si el almacén rechaza el aviso o una
        copia. Una entrega que falla nunca lanza: queda anotada en `deliveries`.
        """
        draft = build_notification(self._catalog, event, await self._locales_of(event))
        copies_to = _check_members(members, group=self._catalog[draft.type].audience == "group")
        # Cada copia se arma en el idioma de su miembro, antes de guardar nada.
        drafts: list[tuple[Draft, str]] = [
            (
                build_notification(
                    self._catalog,
                    {**event, "recipient_id": recipient_id},
                    await self._locales_for(recipient_id, draft.scope),
                ),
                copy_id,
            )
            for recipient_id, copy_id in copies_to
        ]
        at = self._clock() if created_at is None else created_at
        ttl = self._catalog[draft.type].ttl_seconds
        expires = None if ttl is None else at + timedelta(seconds=ttl)
        added = await self._store.add(
            draft, id=self._new_id() if id is None else id, created_at=at, expires_at=expires
        )
        if not added.created:
            # El aviso ya existía: no se copia ni se vuelve a entregar.
            # Reintentar una entrega fallida es decisión de quien llama (`deliver`).
            return NotifyResult(added.notification, created=False, copies=(), deliveries={})
        copies = [
            await self._store.add(copy, id=copy_id, created_at=at, expires_at=expires)
            for copy, copy_id in drafts
        ]
        if self._signal is not None:
            await self._signal.publish(added.notification.recipient_id)
            for copy_result in copies:
                if copy_result.created:
                    await self._signal.publish(copy_result.notification.recipient_id)

        if self._dispatch is not None:
            value = self._dispatch(added.notification)
            if inspect.isawaitable(value):
                await value
            return NotifyResult(
                added.notification, created=True, copies=copies, deliveries={}, dispatched=True
            )
        deliveries = await self._deliver(added.notification, added.notification.created_at)
        return NotifyResult(added.notification, created=True, copies=copies, deliveries=deliveries)

    async def deliver(self, notification: Notification) -> Mapping[str, DeliveryResult]:
        """Entrega un aviso que ya está guardado, sin guardar nada.

        Sirve para avisos que guardó otro (un trigger de la base, otro servicio)
        y para reintentar una entrega que falló. No mira la `dedupe_key` ni hace
        copias, y usa las preferencias, la disponibilidad y el horario de no
        molestar de ahora.

        Lanza `EventRejected` (`invalid_field`, `category`) si la política no
        tiene la categoría del aviso. Una entrega que falla nunca lanza.
        """
        if notification.category not in self._policy:
            raise EventRejected("invalid_field", "category")
        return await self._deliver(notification, self._clock())

    async def retry_due(self, *, now: datetime, limit: int, lease_ms: int) -> list[RetryResult]:
        """Reintenta las entregas del registro que tocan en `now`, como mucho `limit`.

        Cada una se reclama por `lease_ms` milisegundos, así dos procesos no
        reintentan lo mismo. Se entrega sólo por el canal que falló, con las
        preferencias, la disponibilidad y el horario de ahora. Quién la llama y
        cada cuánto es de quien integra.
        """
        if self._log is None:
            raise ValueError("para reintentar hace falta un registro de entregas (`delivery_log`)")
        limit = check_limit(limit)
        if isinstance(lease_ms, bool) or not isinstance(lease_ms, int) or lease_ms < 1:
            raise ValueError("`lease_ms` tiene que ser un entero mayor que cero")
        due = await self._log.due(now=now, limit=limit, claim_until=now + timedelta(milliseconds=lease_ms))
        results: list[RetryResult] = []
        for entry in due:
            notification = await self._store.get(entry.notification_id, entry.recipient_id)
            result, attempted = DeliveryResult("skipped"), False
            if (
                notification is not None
                and not notification.expired(now)
                and notification.category in self._policy
                and entry.channel in await self._targets(notification)
            ):
                silent = await self._is_quiet(notification.recipient_id, now)
                result, attempted = await self._one(notification, entry.channel, silent)
            await self._log.save(_next_entry(entry, result, attempted, now, self._delays))
            results.append(RetryResult(entry.notification_id, entry.channel, result, attempted))
        return results

    async def _targets(self, notification: Notification) -> frozenset[str]:
        overrides = await self._preferences.get_overrides(notification.recipient_id, scope=notification.scope)
        return resolve_channels(
            self._policy, notification.category, overrides, await self._usable(notification)
        )

    async def _one(
        self, notification: Notification, channel_id: str, silent: bool
    ) -> tuple[DeliveryResult, bool]:
        """Entrega por un canal que corresponde. Devuelve el resultado y si se llamó al canal."""
        if silent and not self._policy[notification.category][channel_id].urgent:
            return DeliveryResult("silenced"), False
        title, body = render_for_channel(self._catalog, notification, channel_id)
        if (title, body) != (notification.title, notification.body):
            notification = replace(notification, title=title, body=body)
        return await _deliver(self._channels[channel_id], notification), True

    async def _locales_of(self, event: Mapping[str, object]) -> Sequence[str]:
        recipient_id, scope = event.get("recipient_id"), event.get("scope")
        if not isinstance(recipient_id, str):
            return ()  # `build_notification` lo rechaza
        return await self._locales_for(recipient_id, scope if isinstance(scope, str) else None)

    async def _locales_for(self, recipient_id: str, scope: str | None) -> Sequence[str]:
        if self._locales is None:
            return ()
        value = self._locales(recipient_id, scope)
        return tuple(await value if inspect.isawaitable(value) else value)

    async def _deliver(self, notification: Notification, moment: datetime) -> dict[str, DeliveryResult]:
        """Los pasos 6 a 9 del recorrido. `moment` es el instante para no molestar."""
        targets = await self._targets(notification)
        silent = bool(targets) and await self._is_quiet(notification.recipient_id, moment)
        before: dict[str, DeliveryEntry] = {}
        if self._log is not None and targets:
            before = {entry.channel: entry for entry in await self._log.list_entries(notification.id)}
        deliveries: dict[str, DeliveryResult] = {}
        # `sorted` sobre `str` ordena por punto de código: el orden del spec.
        for channel_id in sorted(targets):
            result, attempted = await self._one(notification, channel_id, silent)
            deliveries[channel_id] = result
            if self._log is not None:
                previous = before.get(channel_id) or DeliveryEntry(
                    notification.id, notification.recipient_id, channel_id, "skipped", 0, moment
                )
                await self._log.save(_next_entry(previous, result, attempted, moment, self._delays))
        return deliveries

    async def _usable(self, notification: Notification) -> list[str]:
        """Los canales configurados que están disponibles para el destinatario del aviso."""
        if self._available is None:
            return list(self._channels)
        value = self._available(notification.recipient_id, notification.scope)
        theirs = set(await value if inspect.isawaitable(value) else value)
        return [channel_id for channel_id in self._channels if channel_id in theirs]

    async def _is_quiet(self, recipient_id: str, moment: datetime) -> bool:
        """Si el destinatario está en su horario de no molestar en ese instante."""
        if self._quiet_hours is None:
            return False
        quiet_hours = await self._quiet_hours.get_quiet_hours(recipient_id)
        if quiet_hours is None or not quiet_hours.enabled:
            return False
        minute = self._local_minute(quiet_hours.timezone, moment)
        # Zona desconocida: ante la duda, se entrega.
        return minute is not None and is_quiet(quiet_hours, minute)


def _check_members(members: Sequence[Mapping[str, object]] | None, *, group: bool) -> list[tuple[str, str]]:
    """Los miembros como `(recipient_id, id)`, o `EventRejected` con `members` de detalle."""
    if members is None:
        return []
    if isinstance(members, (str, bytes)) or not isinstance(members, Sequence):
        raise EventRejected("invalid_field", "members")
    if members and not group:
        raise EventRejected("invalid_field", "members")
    out: list[tuple[str, str]] = []
    for member in members:
        if not isinstance(member, Mapping) or set(member.keys()) != {"recipient_id", "id"}:
            raise EventRejected("invalid_field", "members")
        recipient_id, copy_id = member["recipient_id"], member["id"]
        if (
            not isinstance(recipient_id, str)
            or not recipient_id
            or not isinstance(copy_id, str)
            or not copy_id
        ):
            raise EventRejected("invalid_field", "members")
        out.append((recipient_id, copy_id))
    if len({r for r, _ in out}) != len(out) or len({i for _, i in out}) != len(out):
        raise EventRejected("invalid_field", "members")
    return out


def check_channels(channels: Iterable[DeliveryChannel]) -> dict[str, DeliveryChannel]:
    """Los canales por identificador, o `InvalidChannels`."""
    by_id: dict[str, DeliveryChannel] = {}
    for channel in channels:
        channel_id = channel.id
        if not isinstance(channel_id, str) or not _ID.fullmatch(channel_id):
            raise InvalidChannels(f"canal {channel_id!r}: no es un identificador")
        if channel_id == INBOX:
            raise InvalidChannels(f"`{INBOX}` es la bandeja, no un canal de entrega")
        if channel_id in by_id:
            raise InvalidChannels(f"canal `{channel_id}` repetido")
        by_id[channel_id] = channel
    return by_id


def _next_entry(
    before: DeliveryEntry, result: DeliveryResult, attempted: bool, at: datetime, delays: Sequence[int]
) -> DeliveryEntry:
    """La entrada que queda después de un resultado, con su próximo intento."""
    attempts = before.attempts + (1 if attempted else 0)
    retry = result.outcome == "failed" and 1 <= attempts <= len(delays)
    return DeliveryEntry(
        notification_id=before.notification_id,
        recipient_id=before.recipient_id,
        channel=before.channel,
        outcome=result.outcome,
        attempts=attempts,
        last_attempt_at=at,
        next_attempt_at=at + timedelta(milliseconds=delays[attempts - 1]) if retry else None,
        provider_message_id=result.provider_message_id,
        error=result.error,
    )


async def _deliver(channel: DeliveryChannel, notification: Notification) -> DeliveryResult:
    """Un canal no debería lanzar, pero si lanza no puede cortar a los demás."""
    try:
        result = await channel.send(notification)
    except Exception as error:
        return DeliveryResult("failed", error=f"{type(error).__name__}: {error}")
    if not isinstance(result, DeliveryResult) or result.outcome not in _OUTCOMES:
        return DeliveryResult("failed", error="el canal no devolvió un resultado válido")
    return result
