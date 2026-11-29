"""Corre las secuencias del spec contra un almacén de avisos, de preferencias o de horarios.

Es lo que usa este paquete para probar sus adaptadores, y lo que puede usar
quien escriba el suyo:

    vector = json.loads(Path("spec/vectors/bandeja/basico.json").read_text())
    await run_store_vector(vector, lambda: MiAlmacen(...))

`run_preference_vector` hace lo mismo con `spec/vectors/preferencias-guardadas/`,
`run_quiet_hours_vector` con `spec/vectors/silencio-guardado/`,
`run_delivery_log_vector` con `spec/vectors/registro/` y `run_signal_vector` con
`spec/vectors/senal/`.

Cada vector necesita un almacén vacío.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
from typing import Any

from ._catalog import Draft
from ._inbox import FeedQuery, Notification, StoreError, from_ms, to_ms
from ._quiet import QuietHours, parse_quiet_hours
from ._types import Change
from .ports import (
    DeliveryEntry,
    DeliveryLogStore,
    InboxSignal,
    NotificationStore,
    PreferenceStore,
    QuietHoursStore,
)


def notification_to_wire(item: Notification) -> dict[str, Any]:
    """El aviso con los nombres y las fechas que usan los vectores."""
    return {
        "id": item.id,
        "recipient_id": item.recipient_id,
        "type": item.type,
        "category": item.category,
        "title": item.title,
        "body": item.body,
        "action_url": item.action_url,
        "payload": dict(item.payload),
        "scope": item.scope,
        "dedupe_key": item.dedupe_key,
        "locale": item.locale,
        "created_at_ms": to_ms(item.created_at),
        "expires_at_ms": None if item.expires_at is None else to_ms(item.expires_at),
        "read_at_ms": None if item.read_at is None else to_ms(item.read_at),
    }


async def run_store_vector(
    vector: Mapping[str, Any],
    make_store: Callable[[], NotificationStore | Awaitable[NotificationStore]],
) -> None:
    """Corre un vector de tipo `bandeja`. Lanza `AssertionError` en el primer
    paso que no coincide, diciendo cuál."""
    if vector.get("kind") != "bandeja":
        raise ValueError("run_store_vector sólo corre vectores de tipo `bandeja`")
    made = make_store()
    store = await made if isinstance(made, Awaitable) else made

    for index, step in enumerate(vector["steps"]):
        try:
            got: Any = await _run(store, step)
        except StoreError as error:
            got = {"error": error.reason}
        if got != step["expect"]:
            raise AssertionError(
                f"{vector['id']} paso {index} ({step['note']}), operación `{step['op']}`:\n"
                f"  se esperaba: {step['expect']!r}\n"
                f"  se obtuvo:   {got!r}"
            )


async def _run(store: NotificationStore, step: Mapping[str, Any]) -> Any:
    op = step["op"]
    if op == "add":
        expires = step.get("expires_at_ms")
        result = await store.add(
            Draft(**step["draft"]),
            id=step["id"],
            created_at=from_ms(step["at_ms"]),
            expires_at=None if expires is None else from_ms(expires),
        )
        return {"created": result.created, "notification": notification_to_wire(result.notification)}
    if op == "list":
        query = dict(step["query"])
        cursor = query.pop("cursor", None)
        now = query.pop("now_ms", None)
        page = await store.list_feed(
            FeedQuery(
                **query,
                cursor=None if cursor is None else (from_ms(cursor["created_at_ms"]), cursor["id"]),
                now=None if now is None else from_ms(now),
            )
        )
        return {
            "items": [notification_to_wire(item) for item in page.items],
            "next_cursor": None
            if page.next_cursor is None
            else {"created_at_ms": to_ms(page.next_cursor[0]), "id": page.next_cursor[1]},
        }
    if op == "count_unread":
        now = step.get("now_ms")
        return await store.count_unread(
            step["recipient_id"],
            scope=step["scope"],
            cap=step["cap"],
            now=None if now is None else from_ms(now),
        )
    if op == "mark_read":
        return await store.mark_read(step["id"], step["recipient_id"], from_ms(step["at_ms"]))
    if op == "mark_all_read":
        return await store.mark_all_read(
            step["recipient_id"],
            before=from_ms(step["before_ms"]),
            read_at=from_ms(step["at_ms"]),
            scope=step["scope"],
            category=step["category"],
        )
    if op == "get":
        found = await store.get(step["id"], step["recipient_id"])
        return None if found is None else notification_to_wire(found)
    if op == "delete":
        return await store.delete(step["id"], step["recipient_id"])
    if op == "purge":
        return await store.purge(now=from_ms(step["now_ms"]), limit=step["limit"])
    raise ValueError(f"operación desconocida: {op}")


async def run_preference_vector(
    vector: Mapping[str, Any],
    make_store: Callable[[], PreferenceStore | Awaitable[PreferenceStore]],
) -> None:
    """Corre un vector de tipo `preferencias-guardadas`. Lanza `AssertionError`
    en el primer paso que no coincide, diciendo cuál."""
    if vector.get("kind") != "preferencias-guardadas":
        raise ValueError("run_preference_vector sólo corre vectores de tipo `preferencias-guardadas`")
    made = make_store()
    store = await made if isinstance(made, Awaitable) else made

    for index, step in enumerate(vector["steps"]):
        got: Any
        if step["op"] == "save":
            changes = [Change(c["category"], c["channel"], c["enabled"]) for c in step["changes"]]
            await store.save_changes(step["recipient_id"], changes, scope=step["scope"])
            got = None
        elif step["op"] == "get":
            found = await store.get_overrides(step["recipient_id"], scope=step["scope"])
            got = {category: dict(channels) for category, channels in found.items()}
        else:
            raise ValueError(f"operación desconocida: {step['op']}")
        if got != step["expect"]:
            raise AssertionError(
                f"{vector['id']} paso {index} ({step['note']}), operación `{step['op']}`:\n"
                f"  se esperaba: {step['expect']!r}\n"
                f"  se obtuvo:   {got!r}"
            )


def quiet_hours_to_wire(quiet_hours: QuietHours) -> dict[str, Any]:
    """El horario con los nombres que usan los vectores."""
    return {
        "enabled": quiet_hours.enabled,
        "start": quiet_hours.start,
        "end": quiet_hours.end,
        "timezone": quiet_hours.timezone,
    }


async def run_quiet_hours_vector(
    vector: Mapping[str, Any],
    make_store: Callable[[], QuietHoursStore | Awaitable[QuietHoursStore]],
) -> None:
    """Corre un vector de tipo `silencio-guardado`. Lanza `AssertionError` en el
    primer paso que no coincide, diciendo cuál."""
    if vector.get("kind") != "silencio-guardado":
        raise ValueError("run_quiet_hours_vector sólo corre vectores de tipo `silencio-guardado`")
    made = make_store()
    store = await made if isinstance(made, Awaitable) else made

    for index, step in enumerate(vector["steps"]):
        got: Any
        if step["op"] == "set":
            await store.set_quiet_hours(step["recipient_id"], parse_quiet_hours(step["setting"]))
            got = None
        elif step["op"] == "get":
            found = await store.get_quiet_hours(step["recipient_id"])
            got = None if found is None else quiet_hours_to_wire(found)
        else:
            raise ValueError(f"operación desconocida: {step['op']}")
        if got != step["expect"]:
            raise AssertionError(
                f"{vector['id']} paso {index} ({step['note']}), operación `{step['op']}`:\n"
                f"  se esperaba: {step['expect']!r}\n"
                f"  se obtuvo:   {got!r}"
            )


def entry_to_wire(entry: DeliveryEntry) -> dict[str, Any]:
    """Una entrada del registro con los nombres y las fechas que usan los vectores."""
    return {
        "notification_id": entry.notification_id,
        "recipient_id": entry.recipient_id,
        "channel": entry.channel,
        "outcome": entry.outcome,
        "attempts": entry.attempts,
        "last_attempt_at_ms": to_ms(entry.last_attempt_at),
        "next_attempt_at_ms": None if entry.next_attempt_at is None else to_ms(entry.next_attempt_at),
        "provider_message_id": entry.provider_message_id,
        "error": entry.error,
    }


def entry_from_wire(wire: Mapping[str, Any]) -> DeliveryEntry:
    return DeliveryEntry(
        notification_id=wire["notification_id"],
        recipient_id=wire["recipient_id"],
        channel=wire["channel"],
        outcome=wire["outcome"],
        attempts=wire["attempts"],
        last_attempt_at=from_ms(wire["last_attempt_at_ms"]),
        next_attempt_at=None if wire["next_attempt_at_ms"] is None else from_ms(wire["next_attempt_at_ms"]),
        provider_message_id=wire["provider_message_id"],
        error=wire["error"],
    )


async def run_delivery_log_vector(
    vector: Mapping[str, Any],
    make_store: Callable[[], DeliveryLogStore | Awaitable[DeliveryLogStore]],
) -> None:
    """Corre un vector de tipo `registro`. Lanza `AssertionError` en el primer
    paso que no coincide, diciendo cuál."""
    if vector.get("kind") != "registro":
        raise ValueError("run_delivery_log_vector sólo corre vectores de tipo `registro`")
    made = make_store()
    store = await made if isinstance(made, Awaitable) else made

    for index, step in enumerate(vector["steps"]):
        got: Any
        try:
            if step["op"] == "save":
                await store.save(entry_from_wire(step["entry"]))
                got = None
            elif step["op"] == "list":
                got = [entry_to_wire(e) for e in await store.list_entries(step["notification_id"])]
            elif step["op"] == "due":
                found = await store.due(
                    now=from_ms(step["now_ms"]),
                    limit=step["limit"],
                    claim_until=from_ms(step["claim_until_ms"]),
                )
                got = [entry_to_wire(e) for e in found]
            else:
                raise ValueError(f"operación desconocida: {step['op']}")
        except StoreError as error:
            got = {"error": error.reason}
        if got != step["expect"]:
            raise AssertionError(
                f"{vector['id']} paso {index} ({step['note']}), operación `{step['op']}`:\n"
                f"  se esperaba: {step['expect']!r}\n"
                f"  se obtuvo:   {got!r}"
            )


async def run_signal_vector(
    vector: Mapping[str, Any],
    make_signal: Callable[[], InboxSignal | Awaitable[InboxSignal]],
    *,
    settle_s: float = 0.0,
) -> None:
    """Corre un vector de tipo `senal`. Lanza `AssertionError` en el primer paso
    que no coincide, diciendo cuál.

    Una señal entre procesos avisa un poco después de publicar: `settle_s` es
    cuánto se espera, como mucho, a que lleguen los avisos (y, si no se espera
    ninguno, cuánto se espera para ver que no llegue nada).
    """
    if vector.get("kind") != "senal":
        raise ValueError("run_signal_vector sólo corre vectores de tipo `senal`")
    made = make_signal()
    signal = await made if isinstance(made, Awaitable) else made
    received: list[str] = []
    unsubscribe: dict[str, Callable[[], Awaitable[None]]] = {}

    def listener_for(name: str) -> Callable[[], None]:
        return lambda: received.append(name)

    for index, step in enumerate(vector["steps"]):
        got: Any = None
        if step["op"] == "subscribe":
            unsubscribe[step["listener"]] = await signal.subscribe(
                step["recipient_id"], listener_for(step["listener"])
            )
        elif step["op"] == "unsubscribe":
            await unsubscribe.pop(step["listener"])()
        elif step["op"] == "publish":
            received.clear()
            await signal.publish(step["recipient_id"])
            expected = len(step["expect"])
            waited = 0.0
            while settle_s and waited < settle_s and (len(received) < expected or expected == 0):
                await asyncio.sleep(0.01)
                waited += 0.01
            got = list(received)
        else:
            raise ValueError(f"operación desconocida: {step['op']}")
        if got != step["expect"]:
            raise AssertionError(
                f"{vector['id']} paso {index} ({step['note']}), operación `{step['op']}`:\n"
                f"  se esperaba: {step['expect']!r}\n"
                f"  se obtuvo:   {got!r}"
            )
    for stop in unsubscribe.values():
        await stop()
