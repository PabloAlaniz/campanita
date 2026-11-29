"""Adaptadores de almacén incluidos. Todos pasan las secuencias del spec."""

from .memory import MemoryDeliveryLog, MemoryPreferenceStore, MemoryQuietHoursStore, MemoryStore
from .postgres import (
    PostgresDeliveryLog,
    PostgresPreferenceStore,
    PostgresQuietHoursStore,
    PostgresStore,
    postgres_schema,
)
from .sqlite import SqliteDeliveryLog, SqlitePreferenceStore, SqliteQuietHoursStore, SqliteStore

__all__ = [
    "MemoryDeliveryLog",
    "MemoryPreferenceStore",
    "MemoryQuietHoursStore",
    "MemoryStore",
    "PostgresDeliveryLog",
    "PostgresPreferenceStore",
    "PostgresQuietHoursStore",
    "PostgresStore",
    "SqliteDeliveryLog",
    "SqlitePreferenceStore",
    "SqliteQuietHoursStore",
    "SqliteStore",
    "postgres_schema",
]
