"""Los puertos: lo que campanita necesita de afuera.

El núcleo no conoce la base, el canal ni la superficie que muestra la bandeja.

- `NotificationStore`, `PreferenceStore` y `QuietHoursStore` están
  especificados: su comportamiento es el de las secuencias de
  `spec/vectors/bandeja/`, `spec/vectors/preferencias-guardadas/` y
  `spec/vectors/silencio-guardado/`, y `campanita.conformance` las corre contra
  cualquier adaptador.
- `DeliveryChannel` se usa en el recorrido completo, que está especificado
  (`spec/vectors/recorrido/`). Los canales incluidos son email, Slack y push
  (`campanita.channels`).
- `DeliveryLogStore` es el registro de entregas, también especificado
  (`spec/vectors/registro/`).
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol

from ._catalog import Draft
from ._inbox import AddResult, FeedPage, FeedQuery, Notification
from ._quiet import QuietHours
from ._types import Change, Overrides


class NotificationStore(Protocol):
    """Cualquier base. Todas las lecturas piden `recipient_id`: es el único
    alcance de seguridad, y por eso es un parámetro obligatorio."""

    async def add(
        self, draft: Draft, *, id: str, created_at: datetime, expires_at: datetime | None = None
    ) -> AddResult:
        """Guarda el aviso, salvo que su clave ya exista para esa persona.

        Revisar la clave y guardar tiene que ser atómico: dos pedidos a la vez
        con la misma clave dejan un solo aviso. Lanza `StoreError("duplicate_id")`.
        """
        ...

    async def list_feed(self, query: FeedQuery) -> FeedPage:
        """La bandeja, del más nuevo al más viejo. Lanza `StoreError("invalid_limit")`."""
        ...

    async def count_unread(
        self,
        recipient_id: str,
        *,
        scope: str | None = None,
        cap: int | None = None,
        now: datetime | None = None,
    ) -> int:
        """Cuántos sin leer. Con `cap`, deja de contar al llegar a ese número.
        Con `now`, lo vencido en ese instante no cuenta."""
        ...

    async def mark_read(self, id: str, recipient_id: str, read_at: datetime) -> bool:
        """`True` sólo si hubo transición. Marcar dos veces no mueve la hora.
        Lo vencido en `read_at` no se marca."""
        ...

    async def mark_all_read(
        self,
        recipient_id: str,
        *,
        before: datetime,
        read_at: datetime,
        scope: str | None = None,
        category: str | None = None,
    ) -> int:
        """Marca lo creado antes de `before`, para no tocar lo que llegó después
        de lo que la persona vio. Devuelve cuántos cambió."""
        ...

    async def get(self, id: str, recipient_id: str) -> Notification | None:
        """El aviso con ese `id`, si es de esa persona. No mira el vencimiento."""
        ...

    async def delete(self, id: str, recipient_id: str) -> bool:
        """Borra un aviso de esa persona. `False` si no había."""
        ...

    async def purge(self, *, now: datetime, limit: int) -> int:
        """Borra hasta `limit` avisos vencidos en `now`, de cualquier persona,
        empezando por lo que venció antes. Devuelve cuántos borró. Lanza
        `StoreError("invalid_limit")`."""
        ...


class PreferenceStore(Protocol):
    """Lo que cambió cada persona. Guarda SÓLO los cambios: sin nada guardado,
    valen los valores de la política.

    El almacén no conoce la política. Qué se puede cambiar lo decide
    `validate_patch` antes de guardar.
    """

    async def get_overrides(self, recipient_id: str, *, scope: str | None = None) -> Overrides:
        """Lo guardado para esa persona en ese ámbito. Los ámbitos no se heredan."""
        ...

    async def save_changes(
        self, recipient_id: str, changes: Sequence[Change], *, scope: str | None = None
    ) -> None:
        """Guarda los cambios, todos o ninguno. Si una celda se repite, vale la última."""
        ...


class QuietHoursStore(Protocol):
    """El horario de no molestar de cada persona. Es de la persona, no de un ámbito.

    El almacén guarda el horario que le pasen: lo valida `parse_quiet_hours`
    antes. Su comportamiento es el de `spec/vectors/silencio-guardado/`.
    """

    async def get_quiet_hours(self, recipient_id: str) -> QuietHours | None:
        """El horario de esa persona, o `None` si nunca definió uno."""
        ...

    async def set_quiet_hours(self, recipient_id: str, quiet_hours: QuietHours) -> None:
        """Lo guarda, reemplazando el que hubiera."""
        ...


#: - `sent`: el proveedor aceptó el aviso.
#: - `expired`: el destino ya no existe y el adaptador lo tiene que olvidar.
#: - `failed`: no se pudo entregar.
#: - `skipped`: no había a dónde entregar. Reintentar no sirve.
#: - `silenced`: no lo contesta un canal, lo anota `Notifier`: el canal no se
#:   intentó porque la persona está en su horario de no molestar.
DeliveryOutcome = Literal["sent", "expired", "failed", "skipped", "silenced"]


@dataclass(frozen=True, slots=True)
class DeliveryResult:
    outcome: DeliveryOutcome
    #: Identificador del mensaje en el proveedor, si lo dio.
    provider_message_id: str | None = None
    error: str | None = None


class DeliveryChannel(Protocol):
    """Cualquier canal de entrega fuera de la bandeja.

    Cada adaptador resuelve sus propios destinos a partir del aviso: a qué
    dirección o a qué dispositivos va es asunto suyo. El destinatario y el ámbito
    viajan en el aviso, así que un destino puede cambiar de un ámbito a otro.

    `send` no debería lanzar: informa uno de los resultados de
    `DeliveryOutcome`. Si igual lanza, `Notifier` lo anota como `failed` y sigue
    con los demás canales.

    El recorrido está especificado (`spec/vectors/recorrido/`). Los canales
    incluidos están en `campanita.channels`.
    """

    @property
    def id(self) -> str:
        """El identificador del canal en la política."""
        ...

    async def send(self, notification: Notification) -> DeliveryResult: ...


@dataclass(frozen=True, slots=True)
class DeliveryEntry:
    """Qué pasó con la entrega de un aviso por un canal. Hay una por par."""

    notification_id: str
    recipient_id: str
    channel: str
    #: El último resultado. Sólo `failed` se reintenta.
    outcome: DeliveryOutcome
    #: Cuántas veces se llamó al canal.
    attempts: int
    last_attempt_at: datetime
    #: Cuándo toca reintentar. `None`: no hay reintento.
    next_attempt_at: datetime | None = None
    provider_message_id: str | None = None
    error: str | None = None


class DeliveryLogStore(Protocol):
    """El registro de entregas, sobre cualquier base."""

    async def save(self, entry: DeliveryEntry) -> None:
        """Guarda la entrada y reemplaza la del mismo aviso y canal. Libera su reclamo."""
        ...

    async def list_entries(self, notification_id: str) -> Sequence[DeliveryEntry]:
        """Las entradas de un aviso, por canal."""
        ...

    async def due(self, *, now: datetime, limit: int, claim_until: datetime) -> Sequence[DeliveryEntry]:
        """Reclama hasta `limit` entradas que tocan en `now` y las devuelve.

        Tocan las `failed` con `next_attempt_at` no posterior a `now` y sin un
        reclamo vigente. Quedan reclamadas hasta `claim_until`. Reclamar es
        atómico: dos procesos a la vez no reciben la misma. Lanza
        `StoreError("invalid_limit")`.
        """
        ...


class InboxSignal(Protocol):
    """El aviso de que la bandeja de alguien cambió. No dice qué: quien escucha vuelve a leer.

    Su comportamiento es el de `spec/vectors/senal/`. Las incluidas están en
    `campanita.signals`.
    """

    async def subscribe(
        self, recipient_id: str, listener: Callable[[], None]
    ) -> Callable[[], Awaitable[None]]:
        """Llama a `listener` cada vez que se publique para esa persona.

        Devuelve con qué dejar de escuchar.
        """
        ...

    async def publish(self, recipient_id: str) -> None:
        """Avisa a todos los que escuchan a esa persona, en cualquier proceso conectado."""
        ...
