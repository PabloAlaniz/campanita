"""Señales incluidas: el aviso de que la bandeja de alguien cambió.

Cumplen `campanita.ports.InboxSignal` y pasan las secuencias de
`spec/vectors/senal/`. `MemorySignal` sirve dentro de un proceso;
`PostgresSignal` reparte el aviso entre todos los procesos conectados a la
misma base, con `LISTEN`/`NOTIFY`.
"""

from __future__ import annotations

import asyncio
import contextlib
import re
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from psycopg import AsyncConnection

    from .stores.postgres import PostgresConnection

Listener = Callable[[], None]
Unsubscribe = Callable[[], Awaitable[None]]

_CHANNEL = re.compile(r"[a-z_][a-z0-9_]{0,62}")


class MemorySignal:
    """La señal dentro del proceso. Con varios procesos, cada uno sólo se entera de lo suyo."""

    def __init__(self) -> None:
        self._listeners: dict[str, dict[int, Listener]] = {}
        self._next = 0

    async def subscribe(self, recipient_id: str, listener: Listener) -> Unsubscribe:
        key = self._next
        self._next += 1
        self._listeners.setdefault(recipient_id, {})[key] = listener

        async def unsubscribe() -> None:
            mine = self._listeners.get(recipient_id)
            if mine is not None:
                mine.pop(key, None)
                if not mine:
                    del self._listeners[recipient_id]

        return unsubscribe

    async def publish(self, recipient_id: str) -> None:
        self.notify_local(recipient_id)

    def notify_local(self, recipient_id: str) -> None:
        """Avisa a los oyentes de este proceso. Un oyente que falla no corta a los demás."""
        # Una copia: un oyente puede desuscribirse mientras se avisa.
        for listener in list(self._listeners.get(recipient_id, {}).values()):
            with contextlib.suppress(Exception):
                listener()


class PostgresSignal:
    """La señal sobre Postgres, con `LISTEN`/`NOTIFY` en un solo canal.

    `listen_connection` es una conexión de psycopg 3 propia, con autocommit, que
    la señal usa sólo para escuchar: `start()` la pone a escuchar y `close()` la
    deja. `db` (una conexión o un pool) es por donde se publica. El
    destinatario viaja como el texto del aviso, que en Postgres tiene hasta
    7999 bytes.
    """

    def __init__(
        self,
        listen_connection: AsyncConnection[Any],
        db: PostgresConnection,
        *,
        channel: str = "campanita_inbox",
    ) -> None:
        if not _CHANNEL.fullmatch(channel):
            raise ValueError("el canal tiene que ser un identificador en minúsculas")
        self._listen = listen_connection
        self._db = db
        self._channel = channel
        self._local = MemorySignal()
        self._task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        """Empieza a escuchar. Hay que llamarla una vez, antes de suscribir."""
        if self._task is not None:
            return
        await self._listen.execute(f"LISTEN {self._channel}")
        self._task = asyncio.create_task(self._pump())

    async def close(self) -> None:
        """Deja de escuchar. No cierra las conexiones."""
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
            await self._listen.execute(f"UNLISTEN {self._channel}")

    async def subscribe(self, recipient_id: str, listener: Listener) -> Unsubscribe:
        if self._task is None:
            raise RuntimeError("PostgresSignal: llamá a start() antes de suscribir")
        return await self._local.subscribe(recipient_id, listener)

    async def publish(self, recipient_id: str) -> None:
        from psycopg import AsyncConnection

        sql = "SELECT pg_notify(%s, %s)"
        if isinstance(self._db, AsyncConnection):
            await self._db.execute(sql, (self._channel, recipient_id))
            if not self._db.autocommit:
                # Fuera de una transacción del llamador, el aviso sale al confirmar.
                await self._db.commit()
        else:
            async with self._db.connection() as conn:
                await conn.execute(sql, (self._channel, recipient_id))

    async def _pump(self) -> None:
        async for notify in self._listen.notifies():
            if notify.channel == self._channel:
                self._local.notify_local(notify.payload)
