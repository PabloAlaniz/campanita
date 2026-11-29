"""El canal grabador: el borde falso con el que quien integra prueba su código."""

from __future__ import annotations

import asyncio

from campanita import Change, Notifier, parse_catalog, parse_policy
from campanita.channels import RecordingChannel
from campanita.ports import DeliveryResult
from campanita.stores import MemoryPreferenceStore, MemoryStore

POLICY = parse_policy(
    {
        "activity": {"inapp": {"default": True, "locked": True}, "email": {"default": True}},
    }
)
CATALOG = parse_catalog(
    {
        "comments.new": {"category": "activity", "title": "{author} comentó"},
        "likes.new": {"category": "activity", "title": "A {author} le gustó"},
    },
    POLICY,
)


def notifier(channel: RecordingChannel, preferences: MemoryPreferenceStore | None = None) -> Notifier:
    return Notifier(
        policy=POLICY,
        catalog=CATALOG,
        store=MemoryStore(),
        preferences=preferences or MemoryPreferenceStore(),
        channels=[channel],
    )


def test_anota_lo_que_recibe_y_filtra_por_persona_y_tipo() -> None:
    async def run() -> None:
        email = RecordingChannel("email")
        n = notifier(email)
        await n.notify({"type": "comments.new", "recipient_id": "ana", "payload": {"author": "Beto"}})
        await n.notify({"type": "likes.new", "recipient_id": "ana", "payload": {"author": "Carla"}})
        await n.notify({"type": "comments.new", "recipient_id": "beto", "payload": {"author": "Ana"}})
        assert email.id == "email"
        assert [x.title for x in email.received] == ["Beto comentó", "A Carla le gustó", "Ana comentó"]
        assert [x.type for x in email.sent_to("ana")] == ["comments.new", "likes.new"]
        assert [x.title for x in email.sent_to("ana", type="likes.new")] == ["A Carla le gustó"]
        assert email.sent_to("carla") == []
        email.clear()
        assert email.received == ()

    asyncio.run(run())


def test_pasa_por_las_reglas_de_verdad() -> None:
    async def run() -> None:
        email = RecordingChannel("email")
        preferences = MemoryPreferenceStore()
        n = notifier(email, preferences)
        await preferences.save_changes("ana", [Change("activity", "email", False)])
        await n.notify({"type": "comments.new", "recipient_id": "ana", "payload": {"author": "Beto"}})
        assert email.received == (), "lo apagado no llega al canal"
        await preferences.save_changes("ana", [Change("activity", "email", None)])
        event = {
            "type": "comments.new",
            "recipient_id": "ana",
            "payload": {"author": "Beto"},
            "dedupe_key": "k",
        }
        await n.notify(event)
        await n.notify(event)
        assert len(email.sent_to("ana")) == 1, "lo restablecido vuelve a salir, y un duplicado no sale"

    asyncio.run(run())


def test_contesta_lo_que_se_le_pide() -> None:
    async def run() -> None:
        fijo = RecordingChannel("email", respond=DeliveryResult("failed", error="caído"))
        result = await notifier(fijo).notify(
            {"type": "comments.new", "recipient_id": "ana", "payload": {"author": "Beto"}}
        )
        assert result.deliveries["email"] == DeliveryResult("failed", error="caído")

        segun = RecordingChannel(
            "email",
            respond=lambda x: DeliveryResult("expired" if x.recipient_id == "beto" else "sent"),
        )
        n = notifier(segun)
        a = await n.notify({"type": "comments.new", "recipient_id": "ana", "payload": {"author": "Beto"}})
        b = await n.notify({"type": "comments.new", "recipient_id": "beto", "payload": {"author": "Ana"}})
        assert (a.deliveries["email"].outcome, b.deliveries["email"].outcome) == ("sent", "expired")

    asyncio.run(run())
