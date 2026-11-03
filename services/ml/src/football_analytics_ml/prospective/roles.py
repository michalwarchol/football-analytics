"""Explicit primary and shadow roles.

Promotion writes this file only after confirmation. Loading a missing file
keeps version 1.0.0 as the primary model. Artifacts are not deleted.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

PRIMARY_VERSION = "1.0.0"
SHADOW_VERSION = "1.1.0"


def default_roles() -> dict[str, Any]:
    return {
        "primary": {"xgboost_c": PRIMARY_VERSION, "elo": PRIMARY_VERSION},
        "shadow": {"xgboost_c": SHADOW_VERSION, "elo": SHADOW_VERSION},
        "shadow_enabled": False,
        "automatic_promotion": False,
        "promoted_at": None,
        "rollback_versions": {"xgboost_c": PRIMARY_VERSION, "elo": PRIMARY_VERSION},
    }


def load_roles(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return default_roles()
    payload = json.loads(path.read_text(encoding="utf-8"))
    if payload.get("automatic_promotion") is True:
        raise RuntimeError("Automatic promotion is not allowed.")
    return payload


def promote_model(
    path: Path,
    *,
    model_name: str,
    version: str,
    confirm: bool,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Switch one primary version. Previous artifacts and predictions stay."""
    if model_name not in {"xgboost_c", "elo"}:
        raise RuntimeError("Only xgboost_c and elo can be promoted.")
    if not confirm:
        raise RuntimeError("Promotion requires explicit confirmation. Nothing was changed.")
    if version == PRIMARY_VERSION:
        raise RuntimeError("Version 1.0.0 is already the protected primary version.")
    roles = load_roles(path)
    previous = str(roles["primary"][model_name])
    roles["primary"][model_name] = version
    roles["rollback_versions"][model_name] = previous
    roles["promoted_at"] = (now or datetime.now(timezone.utc)).isoformat()
    roles["automatic_promotion"] = False
    roles["shadow_enabled"] = False
    _write(path, roles)
    return roles


def rollback_models(path: Path, *, confirm: bool, now: datetime | None = None) -> dict[str, Any]:
    """Point both primary models back at version 1.0.0."""
    if not confirm:
        raise RuntimeError("Rollback requires explicit confirmation. Nothing was changed.")
    roles = load_roles(path)
    roles["primary"] = {"xgboost_c": PRIMARY_VERSION, "elo": PRIMARY_VERSION}
    roles["rollback_versions"] = {"xgboost_c": PRIMARY_VERSION, "elo": PRIMARY_VERSION}
    roles["shadow_enabled"] = False
    roles["automatic_promotion"] = False
    roles["rolled_back_at"] = (now or datetime.now(timezone.utc)).isoformat()
    _write(path, roles)
    return roles


def _write(path: Path, roles: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(roles, indent=2) + "\n", encoding="utf-8")
