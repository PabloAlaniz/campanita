"""Un canal que anota lo que recibe, para los tests de quien integra.

Se usa en lugar de un canal real, con el `Notifier` de verdad y un almacén en
memoria: así el test pasa por la política, las preferencias, la deduplicación y
el horario de no molestar, igual que en producción, y sólo cambia el borde.
"""

from __future__ import annotations

from collections.abc import Callable

from .._inbox import Notification
from ..ports import DeliveryResult

#: Lo que contesta el canal: un resultado fijo, o uno que depende del aviso.
RecordingReply = DeliveryResult | Callable[[Notification], DeliveryResult]


class RecordingChannel:
    """Un canal de entrega que no entrega: anota cada aviso y contesta `respond`.

    ```python
    email = RecordingChannel("email")
    notifier = Notifier(..., channels=[email])
    await notifier.notify({...})
    assert [n.type for n in email.sent_to("user-7")] == ["comments.new"]
    ```
    """

    def __init__(self, id: str, *, respond: RecordingReply | None = None) -> None:
        self._id = id
        self._respond: RecordingReply = respond if respond is not None else DeliveryResult("sent")
        self._received: list[Notification] = []

    @property
    def id(self) -> str:
        return self._id

    @property
    def received(self) -> tuple[Notification, ...]:
        """Todo lo que recibió, en el orden en que llegó."""
        return tuple(self._received)

    def sent_to(self, recipient_id: str, *, type: str | None = None) -> list[Notification]:
        """Lo que recibió para esa persona y, si se pide, de ese tipo."""
        return [
            notification
            for notification in self._received
            if notification.recipient_id == recipient_id and (type is None or notification.type == type)
        ]

    def clear(self) -> None:
        """Olvida lo recibido, para empezar otra parte del test."""
        self._received.clear()

    async def send(self, notification: Notification) -> DeliveryResult:
        self._received.append(notification)
        respond = self._respond
        return respond if isinstance(respond, DeliveryResult) else respond(notification)
