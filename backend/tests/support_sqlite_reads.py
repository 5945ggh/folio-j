"""Observe fixture values returned by SQLite through the application's engine."""

import sqlite3
from collections.abc import Generator, Mapping
from contextlib import contextmanager

import pytest
from aiosqlite import Connection
from sqlalchemy import event
from sqlalchemy.engine import Engine
from sqlalchemy.pool import ConnectionPoolEntry


@contextmanager
def observe_sqlite_values(
    engine: Engine, markers: Mapping[str | bytes, str]
) -> Generator[set[str], None, None]:
    loaded: set[str] = set()

    def observe_row(_cursor: sqlite3.Cursor, row: tuple[object, ...]) -> tuple[object, ...]:
        for value in row:
            if isinstance(value, (str, bytes)) and value in markers:
                loaded.add(markers[value])
        return row

    with pytest.MonkeyPatch.context() as probe:

        def observe_connection(
            _connection: object, entry: ConnectionPoolEntry, _proxy: object
        ) -> None:
            driver = entry.driver_connection
            assert isinstance(driver, Connection)
            if driver.row_factory is not observe_row:
                probe.setattr(driver, "row_factory", observe_row)

        event.listen(engine, "checkout", observe_connection)
        try:
            yield loaded
        finally:
            event.remove(engine, "checkout", observe_connection)
