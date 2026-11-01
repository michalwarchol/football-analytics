"""Audit check records, severity, and JSON serialization."""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from enum import Enum
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd


class Status(str, Enum):
    PASS = "PASS"
    WARNING = "WARNING"
    FAIL = "FAIL"
    NOT_CHECKED = "NOT_CHECKED"


# A FAIL always stops the command. A critical NOT_CHECKED also stops it,
# because a required check that did not run is not a pass.
# Incomplete optional coverage stays a WARNING.


@dataclass(frozen=True)
class Check:
    check_id: str
    status: Status
    severity: str
    description: str
    affected_count: int = 0
    record_ids: tuple[str, ...] = ()
    evidence: dict[str, Any] = field(default_factory=dict)
    recommended_action: str = ""
    critical: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "check_id": self.check_id,
            "status": self.status.value,
            "severity": self.severity,
            "critical": self.critical,
            "description": self.description,
            "affected_count": self.affected_count,
            "record_ids": list(self.record_ids),
            "evidence": self.evidence,
            "recommended_action": self.recommended_action,
        }


def check(
    check_id: str,
    status: Status,
    description: str,
    *,
    severity: str,
    affected_count: int = 0,
    record_ids: list[str] | tuple[str, ...] | None = None,
    evidence: dict[str, Any] | None = None,
    recommended_action: str = "",
    critical: bool = False,
) -> Check:
    ids = tuple(str(item) for item in (record_ids or ())[:20])
    return Check(
        check_id=check_id,
        status=status,
        severity=severity,
        description=description,
        affected_count=int(affected_count),
        record_ids=ids,
        evidence=evidence or {},
        recommended_action=recommended_action,
        critical=critical or status is Status.FAIL,
    )


def passed(check_id: str, description: str, *, evidence: dict[str, Any] | None = None) -> Check:
    return check(check_id, Status.PASS, description, severity="info", evidence=evidence)


def warning(
    check_id: str,
    description: str,
    *,
    affected_count: int = 0,
    record_ids: list[str] | None = None,
    evidence: dict[str, Any] | None = None,
    recommended_action: str = "",
    severity: str = "major",
) -> Check:
    return check(
        check_id,
        Status.WARNING,
        description,
        severity=severity,
        affected_count=affected_count,
        record_ids=record_ids,
        evidence=evidence,
        recommended_action=recommended_action,
    )


def failed(
    check_id: str,
    description: str,
    *,
    affected_count: int = 0,
    record_ids: list[str] | None = None,
    evidence: dict[str, Any] | None = None,
    recommended_action: str = "",
    severity: str = "critical",
) -> Check:
    return check(
        check_id,
        Status.FAIL,
        description,
        severity=severity,
        affected_count=affected_count,
        record_ids=record_ids,
        evidence=evidence,
        recommended_action=recommended_action,
        critical=True,
    )


def not_checked(
    check_id: str,
    description: str,
    *,
    critical: bool = False,
    evidence: dict[str, Any] | None = None,
) -> Check:
    return check(
        check_id,
        Status.NOT_CHECKED,
        description,
        severity="critical" if critical else "major",
        evidence=evidence,
        recommended_action="Run the check when its inputs are available.",
        critical=critical,
    )


def exit_code(checks: list[Check]) -> int:
    for item in checks:
        if item.status is Status.FAIL:
            return 1
        if item.status is Status.NOT_CHECKED and item.critical:
            return 1
    return 0


def summarize(checks: list[Check]) -> dict[str, int]:
    counts = {status.value: 0 for status in Status}
    for item in checks:
        counts[item.status.value] += 1
    counts["total"] = len(checks)
    return counts


def to_jsonable(value: Any) -> Any:
    if isinstance(value, Check):
        return to_jsonable(value.to_dict())
    if isinstance(value, Status):
        return value.value
    if isinstance(value, dict):
        return {str(key): to_jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [to_jsonable(item) for item in value]
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, pd.Timestamp):
        if pd.isna(value):
            return None
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating, float)):
        number = float(value)
        if not math.isfinite(number):
            return None
        return number
    if isinstance(value, (np.bool_, bool)):
        return bool(value)
    if value is None or isinstance(value, (str, int)):
        return value
    if isinstance(value, float):
        return None if not math.isfinite(value) else value
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    return str(value)


def write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(to_jsonable(payload), indent=2, sort_keys=True) + "\n", encoding="utf-8")


def render_summary(scope: str, checks: list[Check], output: Path, provenance: dict[str, Any] | None = None) -> str:
    counts = summarize(checks)
    lines = [
        "# Phase 3.3 audit summary",
        "",
        f"Scope: `{scope}`",
        "",
    ]
    if provenance:
        lines.extend(
            [
                f"- Generated at: `{provenance.get('generated_at')}`",
                f"- Feature schema: `{provenance.get('feature_schema_version')}`",
                f"- Dataset version: `{provenance.get('dataset_version')}`",
                f"- Database fingerprint: `{(provenance.get('database') or {}).get('sha256')}`",
                "",
            ]
        )
    lines.extend(
        [
        f"- Total checks: {counts['total']}",
        f"- PASS: {counts['PASS']}",
        f"- WARNING: {counts['WARNING']}",
        f"- FAIL: {counts['FAIL']}",
        f"- NOT_CHECKED: {counts['NOT_CHECKED']}",
        "",
        "Severity: FAIL is a critical integrity failure and exits non-zero.",
        "A critical check that could not run is NOT_CHECKED and also exits non-zero.",
        "Incomplete optional data is a WARNING.",
        "A check is never reported as PASS when it did not run.",
        "",
        ]
    )
    problems = [item for item in checks if item.status in {Status.FAIL, Status.WARNING, Status.NOT_CHECKED}]
    if problems:
        lines.append("## Checks that are not PASS")
        lines.append("")
        for item in problems:
            lines.append(
                f"- `{item.check_id}` {item.status.value} ({item.severity}): {item.description} "
                f"Affected: {item.affected_count}."
            )
        lines.append("")
    lines.append(f"Reports: `{output}`")
    return "\n".join(lines) + "\n"


def sample_ids(values: list[str], limit: int = 15) -> list[str]:
    return sorted({str(value) for value in values})[:limit]
