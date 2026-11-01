"""Prediction ledgers for retrospective and prospective rows.

Retrospective rows do not receive a fabricated prediction timestamp.
Prospective rows are accepted only when the log time is strictly before kickoff.
"""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd

LEDGER_COLUMNS = (
    "match_id",
    "competition_id",
    "competition_name",
    "season_name",
    "model_name",
    "model_version",
    "dataset_variant",
    "dataset_fingerprint",
    "evaluation_fold",
    "evaluation_role",
    "prediction_cutoff",
    "kickoff_time",
    "logged_at",
    "home_win_probability",
    "draw_probability",
    "away_win_probability",
    "actual_result",
    "probability_label",
    "class_order",
)

RETROSPECTIVE_ROLES = frozenset(
    {"development_validation", "exposed_retrospective", "walk_forward", "calibration_experiment"}
)


def validate_ledger(frame: pd.DataFrame) -> pd.DataFrame:
    missing = [column for column in LEDGER_COLUMNS if column not in frame.columns]
    if missing:
        raise ValueError("prediction ledger is missing columns: " + ", ".join(missing))
    checked = frame.loc[:, list(LEDGER_COLUMNS)].copy()
    if checked.empty:
        raise ValueError("prediction ledger has no rows")
    for row in checked.itertuples(index=False):
        _validate_row(row._asdict())
    identity = (
        checked["model_name"].astype(str)
        + "|"
        + checked["evaluation_fold"].astype(str)
        + "|"
        + checked["match_id"].astype(str)
        + "|"
        + checked["probability_label"].astype(str)
    )
    if bool(identity.duplicated().any()):
        raise ValueError("a match has more than one prediction for the same model, fold, and probability label")
    return checked.reset_index(drop=True)


def validate_prospective_row(row: dict[str, Any]) -> None:
    if row.get("evaluation_role") != "prospective":
        raise ValueError("prospective validation requires evaluation_role prospective")
    logged_at = _timestamp(row.get("logged_at"), "logged_at")
    kickoff = _timestamp(row.get("kickoff_time"), "kickoff_time")
    if logged_at >= kickoff:
        raise ValueError("a prospective prediction must be logged strictly before kickoff")
    if row.get("actual_result") not in (None, ""):
        raise ValueError("a prospective ledger row cannot contain an observed result")
    _check_probabilities(row)


def write_ledger(frame: pd.DataFrame, path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    validate_ledger(frame).to_parquet(path, index=False)
    return path


def ledger_rows(
    frame: pd.DataFrame,
    probabilities: Any,
    *,
    model_name: str,
    model_version: str,
    dataset_variant: str,
    dataset_fingerprint: str,
    evaluation_fold: str,
    evaluation_role: str,
    probability_label: str,
) -> list[dict[str, Any]]:
    if evaluation_role == "prospective":
        raise ValueError("use prospective_rows for future fixtures")
    if evaluation_role not in RETROSPECTIVE_ROLES:
        raise ValueError(f"unknown evaluation role {evaluation_role}")
    matrix = probabilities if hasattr(probabilities, "shape") else None
    if matrix is None or len(matrix) != len(frame):
        raise ValueError("probabilities do not match the fixture frame")
    rows: list[dict[str, Any]] = []
    for position, source in enumerate(frame.itertuples(index=False)):
        home, draw, away = (float(matrix[position, 0]), float(matrix[position, 1]), float(matrix[position, 2]))
        rows.append(
            {
                "match_id": str(source.match_id),
                "competition_id": str(source.competition_id),
                "competition_name": str(source.competition_name),
                "season_name": str(source.season_name),
                "model_name": model_name,
                "model_version": model_version,
                "dataset_variant": dataset_variant,
                "dataset_fingerprint": dataset_fingerprint,
                "evaluation_fold": evaluation_fold,
                "evaluation_role": evaluation_role,
                "prediction_cutoff": pd.Timestamp(source.prediction_cutoff).isoformat(),
                "kickoff_time": pd.Timestamp(source.kickoff_time).isoformat(),
                "logged_at": None,
                "home_win_probability": home,
                "draw_probability": draw,
                "away_win_probability": away,
                "actual_result": str(source.match_result),
                "probability_label": probability_label,
                "class_order": "H,D,A",
            }
        )
    return rows


def prospective_rows(
    frame: pd.DataFrame,
    probabilities: Any,
    *,
    model_name: str,
    model_version: str,
    dataset_variant: str,
    dataset_fingerprint: str,
    logged_at: datetime,
    probability_label: str,
) -> list[dict[str, Any]]:
    """Build prospective rows. Historical kickoffs are rejected."""
    if logged_at.tzinfo is None:
        raise ValueError("logged_at must be timezone-aware")
    rows: list[dict[str, Any]] = []
    for position, source in enumerate(frame.itertuples(index=False)):
        row = {
            "match_id": str(source.match_id),
            "competition_id": str(source.competition_id),
            "competition_name": str(source.competition_name),
            "season_name": str(source.season_name),
            "model_name": model_name,
            "model_version": model_version,
            "dataset_variant": dataset_variant,
            "dataset_fingerprint": dataset_fingerprint,
            "evaluation_fold": "prospective",
            "evaluation_role": "prospective",
            "prediction_cutoff": pd.Timestamp(source.prediction_cutoff).isoformat(),
            "kickoff_time": pd.Timestamp(source.kickoff_time).isoformat(),
            "logged_at": logged_at.astimezone(timezone.utc).isoformat(),
            "home_win_probability": float(probabilities[position, 0]),
            "draw_probability": float(probabilities[position, 1]),
            "away_win_probability": float(probabilities[position, 2]),
            "actual_result": None,
            "probability_label": probability_label,
            "class_order": "H,D,A",
        }
        validate_prospective_row(row)
        rows.append(row)
    return rows


def _validate_row(row: dict[str, Any]) -> None:
    role = row["evaluation_role"]
    if role == "prospective":
        validate_prospective_row(row)
        return
    if role not in RETROSPECTIVE_ROLES:
        raise ValueError(f"unknown evaluation role {role}")
    if row["logged_at"] not in (None, ""):
        raise ValueError("retrospective predictions must not carry a fabricated logged_at")
    if str(row["actual_result"]) not in {"H", "D", "A"}:
        raise ValueError("retrospective predictions require an observed H, D, or A result")
    if role == "exposed_retrospective" and str(row["season_name"]) not in {"2024/2025", "2025/2026"}:
        raise ValueError("exposed retrospective rows must use an exposed season")
    _check_probabilities(row)


def _check_probabilities(row: dict[str, Any]) -> None:
    from football_analytics_ml.models.base import validate_outcome_probabilities

    validate_outcome_probabilities(
        float(row["home_win_probability"]),
        float(row["draw_probability"]),
        float(row["away_win_probability"]),
    )
    if row.get("class_order") != "H,D,A":
        raise ValueError("class order must be H,D,A")


def _timestamp(value: Any, name: str) -> pd.Timestamp:
    if value in (None, ""):
        raise ValueError(f"{name} is required")
    stamp = pd.Timestamp(value)
    if stamp.tzinfo is None:
        stamp = stamp.tz_localize("UTC")
    else:
        stamp = stamp.tz_convert("UTC")
    return stamp
