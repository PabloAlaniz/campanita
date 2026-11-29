"""Un almacén sobre SQLite, con el módulo `sqlite3` de la biblioteca estándar.

Las consultas corren en el mismo hilo y bloquean mientras duran. Alcanza para
aplicaciones chicas, herramientas y tests; para una base con mucha concurrencia
conviene un adaptador sobre un driver asíncrono, que tiene que pasar las mismas
secuencias (`campanita.conformance`).
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Sequence
from datetime import datetime

from .._catalog import Draft
from .._inbox import (
    AddResult,
    FeedPage,
    FeedQuery,
    Notification,
    StoreError,
    check_cap,
    check_limit,
    from_ms,
    to_ms,
)
from .._quiet import QuietHours
from .._types import Change, Overrides
from ..ports import DeliveryEntry, DeliveryOutcome

# El texto se compara byte a byte (la colación BINARY de SQLite), que en UTF-8
# coincide con el orden por punto de código que pide el spec.
_SCHEMA = """
CREATE TABLE IF NOT EXISTS {table} (
    id            TEXT PRIMARY KEY,
    recipient_id  TEXT NOT NULL,
    type          TEXT NOT NULL,
    category      TEXT NOT NULL,
    title         TEXT NOT NULL,
    body          TEXT,
    action_url    TEXT,
    payload       TEXT NOT NULL,
    scope         TEXT,
    dedupe_key    TEXT,
    created_at_ms INTEGER NOT NULL,
    read_at_ms    INTEGER,
    expires_at_ms INTEGER,
    locale        TEXT
);
"""
# Los índices van aparte: una tabla de una versión anterior recibe antes las
# columnas que le faltan (ver `create_schema`).
_INDEXES = """
CREATE INDEX IF NOT EXISTS {table}_exp
    ON {table} (expires_at_ms, id) WHERE expires_at_ms IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS {table}_dedupe
    ON {table} (recipient_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS {table}_feed
    ON {table} (recipient_id, created_at_ms DESC, id DESC);
"""
_COLUMNS = (
    "id, recipient_id, type, category, title, body, action_url, payload, scope, dedupe_key,"
    " created_at_ms, read_at_ms, expires_at_ms, locale"
)
#: Las columnas que se agregaron después de la primera versión, con su tipo.
_ADDED = (("expires_at_ms", "INTEGER"), ("locale", "TEXT"))


class SqliteStore:
    """Usa la conexión que le pasan y no la cierra."""

    def __init__(self, connection: sqlite3.Connection, *, table: str = "campanita_notifications") -> None:
        if not table.isidentifier():
            raise ValueError("el nombre de la tabla tiene que ser un identificador")
        self._db = connection
        self._table = table

    def create_schema(self) -> None:
        """Crea la tabla y los índices si no existen.

        A una tabla de una versión anterior le agrega las columnas que le faltan.
        """
        self._db.executescript(_SCHEMA.format(table=self._table))
        columns = {row[1] for row in self._db.execute(f"PRAGMA table_info({self._table})")}
        for column, kind in _ADDED:
            if column not in columns:
                self._db.execute(f"ALTER TABLE {self._table} ADD COLUMN {column} {kind}")
                self._db.commit()
        self._db.executescript(_INDEXES.format(table=self._table))

    async def add(
        self, draft: Draft, *, id: str, created_at: datetime, expires_at: datetime | None = None
    ) -> AddResult:
        # BEGIN IMMEDIATE toma el bloqueo de escritura antes de mirar la clave:
        # revisar y guardar es una sola operación.
        self._db.execute("BEGIN IMMEDIATE")
        try:
            if draft.dedupe_key is not None:
                existing = self._db.execute(
                    f"SELECT {_COLUMNS} FROM {self._table} WHERE recipient_id = ? AND dedupe_key = ?",
                    (draft.recipient_id, draft.dedupe_key),
                ).fetchone()
                if existing is not None:
                    self._db.execute("ROLLBACK")
                    return AddResult(_row(existing), created=False)
            item = Notification.from_draft(draft, id=id, created_at=created_at, expires_at=expires_at)
            try:
                self._db.execute(
                    f"INSERT INTO {self._table} ({_COLUMNS})"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
                    (
                        item.id,
                        item.recipient_id,
                        item.type,
                        item.category,
                        item.title,
                        item.body,
                        item.action_url,
                        json.dumps(dict(item.payload), ensure_ascii=False),
                        item.scope,
                        item.dedupe_key,
                        to_ms(item.created_at),
                        None if item.expires_at is None else to_ms(item.expires_at),
                        item.locale,
                    ),
                )
            except sqlite3.IntegrityError as error:
                self._db.execute("ROLLBACK")
                raise StoreError("duplicate_id") from error
            self._db.execute("COMMIT")
        except sqlite3.Error:
            if self._db.in_transaction:
                self._db.execute("ROLLBACK")
            raise
        return AddResult(item, created=True)

    async def list_feed(self, query: FeedQuery) -> FeedPage:
        limit = check_limit(query.limit)
        where, params = self._visible(query.recipient_id, query.scope, query.now)
        if query.unread_only:
            where += " AND read_at_ms IS NULL"
        if query.category is not None:
            where += " AND category = ?"
            params.append(query.category)
        if query.cursor is not None:
            where += " AND (created_at_ms, id) < (?, ?)"
            params += [to_ms(query.cursor[0]), query.cursor[1]]
        # Uno de más, para saber si queda otra página sin contar.
        rows = self._db.execute(
            f"SELECT {_COLUMNS} FROM {self._table} WHERE {where}"
            " ORDER BY created_at_ms DESC, id DESC LIMIT ?",
            (*params, limit + 1),
        ).fetchall()
        page = tuple(_row(row) for row in rows[:limit])
        more = len(rows) > limit
        return FeedPage(page, (page[-1].created_at, page[-1].id) if page and more else None)

    async def count_unread(
        self,
        recipient_id: str,
        *,
        scope: str | None = None,
        cap: int | None = None,
        now: datetime | None = None,
    ) -> int:
        cap = check_cap(cap)
        where, params = self._visible(recipient_id, scope, now)
        inner = f"SELECT 1 FROM {self._table} WHERE {where} AND read_at_ms IS NULL"
        if cap is not None:
            inner += " LIMIT ?"
            params.append(cap)
        (total,) = self._db.execute(f"SELECT COUNT(*) FROM ({inner})", params).fetchone()
        return int(total)

    async def mark_read(self, id: str, recipient_id: str, read_at: datetime) -> bool:
        with self._db:
            cursor = self._db.execute(
                f"UPDATE {self._table} SET read_at_ms = ?"
                " WHERE id = ? AND recipient_id = ? AND read_at_ms IS NULL"
                " AND (expires_at_ms IS NULL OR expires_at_ms > ?)",
                (to_ms(read_at), id, recipient_id, to_ms(read_at)),
            )
        return cursor.rowcount == 1

    async def mark_all_read(
        self,
        recipient_id: str,
        *,
        before: datetime,
        read_at: datetime,
        scope: str | None = None,
        category: str | None = None,
    ) -> int:
        where, params = self._visible(recipient_id, scope, read_at)
        where += " AND read_at_ms IS NULL AND created_at_ms < ?"
        params.append(to_ms(before))
        if category is not None:
            where += " AND category = ?"
            params.append(category)
        with self._db:
            cursor = self._db.execute(
                f"UPDATE {self._table} SET read_at_ms = ? WHERE {where}", (to_ms(read_at), *params)
            )
        return cursor.rowcount

    async def get(self, id: str, recipient_id: str) -> Notification | None:
        row = self._db.execute(
            f"SELECT {_COLUMNS} FROM {self._table} WHERE id = ? AND recipient_id = ?", (id, recipient_id)
        ).fetchone()
        return None if row is None else _row(row)

    async def delete(self, id: str, recipient_id: str) -> bool:
        with self._db:
            cursor = self._db.execute(
                f"DELETE FROM {self._table} WHERE id = ? AND recipient_id = ?", (id, recipient_id)
            )
        return cursor.rowcount == 1

    async def purge(self, *, now: datetime, limit: int) -> int:
        limit = check_limit(limit)
        with self._db:
            cursor = self._db.execute(
                f"DELETE FROM {self._table} WHERE id IN ("
                f" SELECT id FROM {self._table} WHERE expires_at_ms <= ?"
                " ORDER BY expires_at_ms, id LIMIT ?)",
                (to_ms(now), limit),
            )
        return cursor.rowcount

    @staticmethod
    def _visible(
        recipient_id: str, scope: str | None, now: datetime | None = None
    ) -> tuple[str, list[object]]:
        where = "recipient_id = ?"
        params: list[object] = [recipient_id]
        if scope is not None:
            where += " AND (scope IS NULL OR scope = ?)"
            params.append(scope)
        if now is not None:
            where += " AND (expires_at_ms IS NULL OR expires_at_ms > ?)"
            params.append(to_ms(now))
        return where, params


def _row(row: tuple[object, ...]) -> Notification:
    (
        id,
        recipient_id,
        type_,
        category,
        title,
        body,
        action_url,
        payload,
        scope,
        dedupe_key,
        created,
        read,
        expires,
        locale,
    ) = row
    return Notification(
        id=str(id),
        recipient_id=str(recipient_id),
        type=str(type_),
        category=str(category),
        title=str(title),
        body=None if body is None else str(body),
        action_url=None if action_url is None else str(action_url),
        payload=json.loads(str(payload)),
        scope=None if scope is None else str(scope),
        dedupe_key=None if dedupe_key is None else str(dedupe_key),
        created_at=from_ms(int(str(created))),
        read_at=None if read is None else from_ms(int(str(read))),
        expires_at=None if expires is None else from_ms(int(str(expires))),
        locale=None if locale is None else str(locale),
    )


# "Sin ámbito" y "ámbito de texto vacío" son cosas distintas, y en SQL un NULL
# no entra en una clave primaria. `has_scope` los separa sin inventar un valor
# reservado.
_PREFERENCES_SCHEMA = """
CREATE TABLE IF NOT EXISTS {table} (
    recipient_id TEXT NOT NULL,
    has_scope    INTEGER NOT NULL,
    scope        TEXT NOT NULL,
    category     TEXT NOT NULL,
    channel      TEXT NOT NULL,
    enabled      INTEGER NOT NULL,
    PRIMARY KEY (recipient_id, has_scope, scope, category, channel)
) WITHOUT ROWID;
"""


class SqlitePreferenceStore:
    """Las preferencias guardadas, sobre SQLite. Usa la conexión que le pasan y no la cierra."""

    def __init__(self, connection: sqlite3.Connection, *, table: str = "campanita_preferences") -> None:
        if not table.isidentifier():
            raise ValueError("el nombre de la tabla tiene que ser un identificador")
        self._db = connection
        self._table = table

    def create_schema(self) -> None:
        """Crea la tabla si no existe."""
        self._db.executescript(_PREFERENCES_SCHEMA.format(table=self._table))

    async def get_overrides(self, recipient_id: str, *, scope: str | None = None) -> Overrides:
        rows = self._db.execute(
            f"SELECT category, channel, enabled FROM {self._table}"
            " WHERE recipient_id = ? AND has_scope = ? AND scope = ?",
            (recipient_id, *_scope_key(scope)),
        ).fetchall()
        out: dict[str, dict[str, bool]] = {}
        for category, channel, enabled in rows:
            out.setdefault(str(category), {})[str(channel)] = bool(enabled)
        return out

    async def save_changes(
        self, recipient_id: str, changes: Sequence[Change], *, scope: str | None = None
    ) -> None:
        if not changes:
            return
        key = _scope_key(scope)
        # Una transacción: se guardan todos los cambios o ninguno.
        self._db.execute("BEGIN IMMEDIATE")
        upsert = (
            f"INSERT INTO {self._table} (recipient_id, has_scope, scope, category, channel, enabled)"
            " VALUES (?, ?, ?, ?, ?, ?)"
            " ON CONFLICT (recipient_id, has_scope, scope, category, channel)"
            " DO UPDATE SET enabled = excluded.enabled"
        )
        delete = (
            f"DELETE FROM {self._table}"
            " WHERE recipient_id = ? AND has_scope = ? AND scope = ? AND category = ? AND channel = ?"
        )
        try:
            # En orden: si un pedido repite una celda, vale la última.
            for change in changes:
                if change.enabled is None:
                    self._db.execute(delete, (recipient_id, *key, change.category, change.channel))
                else:
                    self._db.execute(
                        upsert, (recipient_id, *key, change.category, change.channel, int(change.enabled))
                    )
        except BaseException:
            self._db.execute("ROLLBACK")
            raise
        self._db.execute("COMMIT")


def _scope_key(scope: str | None) -> tuple[int, str]:
    return (0, "") if scope is None else (1, scope)


_QUIET_HOURS_SCHEMA = """
CREATE TABLE IF NOT EXISTS {table} (
    recipient_id TEXT PRIMARY KEY,
    enabled      INTEGER NOT NULL,
    start_time   TEXT NOT NULL,
    end_time     TEXT NOT NULL,
    timezone     TEXT NOT NULL
) WITHOUT ROWID;
"""


class SqliteQuietHoursStore:
    """Los horarios de no molestar, sobre SQLite. Usa la conexión que le pasan y no la cierra."""

    def __init__(self, connection: sqlite3.Connection, *, table: str = "campanita_quiet_hours") -> None:
        if not table.isidentifier():
            raise ValueError("el nombre de la tabla tiene que ser un identificador")
        self._db = connection
        self._table = table

    def create_schema(self) -> None:
        """Crea la tabla si no existe."""
        self._db.executescript(_QUIET_HOURS_SCHEMA.format(table=self._table))

    async def get_quiet_hours(self, recipient_id: str) -> QuietHours | None:
        row = self._db.execute(
            f"SELECT enabled, start_time, end_time, timezone FROM {self._table} WHERE recipient_id = ?",
            (recipient_id,),
        ).fetchone()
        if row is None:
            return None
        enabled, start, end, timezone = row
        return QuietHours(enabled=bool(enabled), start=str(start), end=str(end), timezone=str(timezone))

    async def set_quiet_hours(self, recipient_id: str, quiet_hours: QuietHours) -> None:
        self._db.execute(
            f"INSERT INTO {self._table} (recipient_id, enabled, start_time, end_time, timezone)"
            " VALUES (?, ?, ?, ?, ?)"
            " ON CONFLICT (recipient_id) DO UPDATE SET enabled = excluded.enabled,"
            " start_time = excluded.start_time, end_time = excluded.end_time, timezone = excluded.timezone",
            (
                recipient_id,
                int(quiet_hours.enabled),
                quiet_hours.start,
                quiet_hours.end,
                quiet_hours.timezone,
            ),
        )
        self._db.commit()


_DELIVERIES_SCHEMA = """
CREATE TABLE IF NOT EXISTS {table} (
    notification_id     TEXT NOT NULL,
    channel             TEXT NOT NULL,
    recipient_id        TEXT NOT NULL,
    outcome             TEXT NOT NULL,
    attempts            INTEGER NOT NULL,
    last_attempt_at_ms  INTEGER NOT NULL,
    next_attempt_at_ms  INTEGER,
    provider_message_id TEXT,
    error               TEXT,
    claimed_until_ms    INTEGER,
    PRIMARY KEY (notification_id, channel)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS {table}_due
    ON {table} (next_attempt_at_ms) WHERE outcome = 'failed' AND next_attempt_at_ms IS NOT NULL;
"""
_ENTRY_COLUMNS = (
    "notification_id, recipient_id, channel, outcome, attempts, last_attempt_at_ms, next_attempt_at_ms,"
    " provider_message_id, error"
)


class SqliteDeliveryLog:
    """El registro de entregas, sobre SQLite. Usa la conexión que le pasan y no la cierra."""

    def __init__(self, connection: sqlite3.Connection, *, table: str = "campanita_deliveries") -> None:
        if not table.isidentifier():
            raise ValueError("el nombre de la tabla tiene que ser un identificador")
        self._db = connection
        self._table = table

    def create_schema(self) -> None:
        """Crea la tabla y el índice si no existen."""
        self._db.executescript(_DELIVERIES_SCHEMA.format(table=self._table))

    async def save(self, entry: DeliveryEntry) -> None:
        with self._db:
            # Reemplazar la fila entera también borra el reclamo.
            self._db.execute(
                f"INSERT OR REPLACE INTO {self._table} ({_ENTRY_COLUMNS}, claimed_until_ms)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
                _entry_params(entry),
            )

    async def list_entries(self, notification_id: str) -> list[DeliveryEntry]:
        rows = self._db.execute(
            f"SELECT {_ENTRY_COLUMNS} FROM {self._table} WHERE notification_id = ? ORDER BY channel",
            (notification_id,),
        ).fetchall()
        return [_entry(row) for row in rows]

    async def due(self, *, now: datetime, limit: int, claim_until: datetime) -> list[DeliveryEntry]:
        limit = check_limit(limit)
        at = to_ms(now)
        # BEGIN IMMEDIATE toma el bloqueo de escritura antes de mirar: reclamar
        # es una sola operación.
        self._db.execute("BEGIN IMMEDIATE")
        try:
            rows = self._db.execute(
                f"SELECT {_ENTRY_COLUMNS} FROM {self._table}"
                " WHERE outcome = 'failed' AND next_attempt_at_ms IS NOT NULL AND next_attempt_at_ms <= ?"
                " AND (claimed_until_ms IS NULL OR claimed_until_ms <= ?)"
                " ORDER BY next_attempt_at_ms, notification_id, channel LIMIT ?",
                (at, at, limit),
            ).fetchall()
            self._db.executemany(
                f"UPDATE {self._table} SET claimed_until_ms = ? WHERE notification_id = ? AND channel = ?",
                [(to_ms(claim_until), row[0], row[2]) for row in rows],
            )
            self._db.execute("COMMIT")
        except BaseException:
            if self._db.in_transaction:
                self._db.execute("ROLLBACK")
            raise
        return [_entry(row) for row in rows]


def _entry_params(entry: DeliveryEntry) -> tuple[object, ...]:
    return (
        entry.notification_id,
        entry.recipient_id,
        entry.channel,
        entry.outcome,
        entry.attempts,
        to_ms(entry.last_attempt_at),
        None if entry.next_attempt_at is None else to_ms(entry.next_attempt_at),
        entry.provider_message_id,
        entry.error,
    )


def _entry(row: tuple[object, ...]) -> DeliveryEntry:
    notification_id, recipient_id, channel, outcome, attempts, last, next_, provider, error = row
    kind: DeliveryOutcome = str(outcome)  # type: ignore[assignment]
    return DeliveryEntry(
        notification_id=str(notification_id),
        recipient_id=str(recipient_id),
        channel=str(channel),
        outcome=kind,
        attempts=int(str(attempts)),
        last_attempt_at=from_ms(int(str(last))),
        next_attempt_at=None if next_ is None else from_ms(int(str(next_))),
        provider_message_id=None if provider is None else str(provider),
        error=None if error is None else str(error),
    )
