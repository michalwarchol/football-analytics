"""Read-only SQL helpers. Statements are static; parameters are bound."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from sqlalchemy import text
from sqlalchemy.engine import Engine


def fetch_all(engine: Engine, statement: str, parameters: Mapping[str, Any] | None = None) -> list[dict[str, Any]]:
    with engine.connect() as connection:
        rows = connection.execute(text(statement), dict(parameters or {})).mappings()
        return [dict(row) for row in rows]


def fetch_one(engine: Engine, statement: str, parameters: Mapping[str, Any] | None = None) -> dict[str, Any]:
    rows = fetch_all(engine, statement, parameters)
    if len(rows) != 1:
        raise RuntimeError(f"Expected one row, got {len(rows)}")
    return rows[0]


def scalar(engine: Engine, statement: str, parameters: Mapping[str, Any] | None = None) -> Any:
    with engine.connect() as connection:
        return connection.execute(text(statement), dict(parameters or {})).scalar_one()
