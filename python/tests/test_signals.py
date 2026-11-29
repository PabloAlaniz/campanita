"""La señal de cambios y el flujo de `/events`."""

from __future__ import annotations

import asyncio
import json
from collections.abc import MutableMapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from campanita import Draft, Notifier, parse_catalog, parse_policy
from campanita.conformance import run_signal_vector
from campanita.http import InboxApp
from campanita.signals import MemorySignal
from campanita.stores import MemoryPreferenceStore, MemoryStore

VECTORS = sorted((Path(__file__).resolve().parents[2] / "spec" / "vectors" / "senal").glob("*.json"))
POLICY = parse_policy({"activity": {"inapp": {"default": True, "locked": True}}})
T0 = datetime(2030, 1, 1, tzinfo=UTC)


def draft(**changes: Any) -> Draft:
    base: dict[str, Any] = {
        "recipient_id": "ana",
        "type": "nota",
        "category": "activity",
        "title": "Aviso",
        "body": None,
        "action_url": None,
        "payload": {},
        "scope": None,
        "dedupe_key": None,
    }
    return Draft(**{**base, **changes})


def test_hay_secuencias_de_la_senal() -> None:
    assert VECTORS


@pytest.mark.parametrize("path", VECTORS, ids=lambda p: p.stem)
def test_secuencia_de_la_senal(path: Path) -> None:
    asyncio.run(run_signal_vector(json.loads(path.read_text(encoding="utf-8")), MemorySignal))


def test_un_oyente_que_falla_no_corta_a_los_demas() -> None:
    async def run() -> None:
        signal = MemorySignal()
        got: list[str] = []

        def boom() -> None:
            raise RuntimeError("roto")

        await signal.subscribe("ana", boom)
        await signal.subscribe("ana", lambda: got.append("b"))
        await signal.publish("ana")
        assert got == ["b"]

    asyncio.run(run())


def test_el_recorrido_publica_lo_nuevo_y_no_lo_repetido() -> None:
    async def run() -> None:
        signal = MemorySignal()
        heard: list[str] = []
        for who in ("ana", "equipo", "beto"):
            await signal.subscribe(who, lambda who=who: heard.append(who))
        catalog = parse_catalog(
            {
                "nota": {"category": "activity", "title": "Hola"},
                "grupo": {"category": "activity", "title": "Hola", "audience": "group"},
            },
            POLICY,
        )
        notifier = Notifier(
            policy=POLICY,
            catalog=catalog,
            store=MemoryStore(),
            preferences=MemoryPreferenceStore(),
            signal=signal,
        )
        await notifier.notify({"type": "nota", "recipient_id": "ana", "dedupe_key": "k"})
        await notifier.notify({"type": "nota", "recipient_id": "ana", "dedupe_key": "k"})
        assert heard == ["ana"]
        heard.clear()
        await notifier.notify(
            {"type": "grupo", "recipient_id": "equipo"}, members=[{"recipient_id": "beto", "id": "c1"}]
        )
        assert heard == ["equipo", "beto"]

    asyncio.run(run())


class Conexion:
    """Una conexión a `/events` que se puede leer de a eventos y cerrar."""

    def __init__(self, app: InboxApp, who: str, query: bytes = b"") -> None:
        self.closed = asyncio.Event()
        self.chunks: asyncio.Queue[str] = asyncio.Queue()
        self.asked = False
        scope = {
            "type": "http",
            "method": "GET",
            "root_path": "",
            "path": "/events",
            "raw_path": b"/events",
            "query_string": query,
            "headers": [],
            "campanita.test.as": who,
        }
        self.task = asyncio.ensure_future(app(scope, self.receive, self.send))

    async def receive(self) -> dict[str, Any]:
        if not self.asked:
            self.asked = True
            return {"type": "http.request", "body": b"", "more_body": False}
        await self.closed.wait()
        return {"type": "http.disconnect"}

    async def send(self, message: MutableMapping[str, Any]) -> None:
        if message["type"] == "http.response.body" and message.get("body"):
            await self.chunks.put(message["body"].decode())

    async def next(self) -> str:
        return await asyncio.wait_for(self.chunks.get(), timeout=2)

    async def close(self) -> None:
        self.closed.set()
        await asyncio.wait_for(self.task, timeout=2)


def test_el_flujo_avisa_cuando_cambia_y_sólo_entonces() -> None:
    async def run() -> None:
        store, signal = MemoryStore(), MemorySignal()
        await store.add(draft(), id="n1", created_at=T0)
        await store.add(draft(), id="n2", created_at=T0)
        app = InboxApp(
            store=store, resolve_recipient=lambda s: s["campanita.test.as"], signal=signal, now=lambda: T0
        )
        ana = Conexion(app, "ana")
        assert await ana.next() == 'event: unread\ndata: {"count":2,"capped":false}\n\n'
        await signal.publish("ana")  # nada cambió: no sale nada
        await signal.publish("beto")  # es de otra persona
        await store.mark_read("n1", "ana", T0)
        await signal.publish("ana")
        assert await ana.next() == 'event: unread\ndata: {"count":1,"capped":false}\n\n'
        assert ana.chunks.empty()
        await ana.close()

    asyncio.run(run())


def test_marcar_por_http_avisa_a_las_otras_pestanas() -> None:
    async def run() -> None:
        store, signal = MemoryStore(), MemorySignal()
        await store.add(draft(), id="n1", created_at=T0)
        app = InboxApp(
            store=store, resolve_recipient=lambda s: s["campanita.test.as"], signal=signal, now=lambda: T0
        )
        ana = Conexion(app, "ana")
        await ana.next()
        sent: list[MutableMapping[str, Any]] = []

        async def receive() -> dict[str, Any]:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message: MutableMapping[str, Any]) -> None:
            sent.append(message)

        scope = {
            "type": "http",
            "method": "POST",
            "root_path": "",
            "path": "/feed/n1/read",
            "raw_path": b"/feed/n1/read",
            "query_string": b"",
            "headers": [],
            "campanita.test.as": "ana",
        }
        await app(scope, receive, send)
        assert await ana.next() == 'event: unread\ndata: {"count":0,"capped":false}\n\n'
        await ana.close()

    asyncio.run(run())


def test_sin_eventos_manda_un_comentario_y_al_cerrar_deja_de_escuchar() -> None:
    async def run() -> None:
        store, signal = MemoryStore(), MemorySignal()
        app = InboxApp(
            store=store,
            resolve_recipient=lambda s: s["campanita.test.as"],
            signal=signal,
            now=lambda: T0,
            retry_ms=2000,
            keepalive_ms=20,
        )
        ana = Conexion(app, "ana")
        assert (await ana.next()).startswith("retry: 2000\nevent: unread\n")
        assert (await ana.next()).startswith(":")
        await ana.close()
        assert signal._listeners == {}

    asyncio.run(run())


def test_las_opciones_se_validan() -> None:
    with pytest.raises(ValueError, match="retry_ms"):
        InboxApp(store=MemoryStore(), resolve_recipient=lambda s: None, retry_ms=0)
