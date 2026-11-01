"""Domain checks for feature distributions.

An extreme but possible football result is suspicious, not automatically invalid.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.audit.checks import Check, failed, passed, warning
from football_analytics_ml.features.registry import FEATURE_NAMES

INVALID_REST_DAYS = 0.0
SUSPICIOUS_REST_DAYS = 400.0
SUSPICIOUS_XG = 8.0
SUSPICIOUS_GOALS = 6.0


def audit_anomalies(frame: pd.DataFrame | None) -> tuple[list[Check], dict[str, Any]]:
    if frame is None or frame.empty:
        return [failed("anomalies.frame", "The feature frame is empty.", recommended_action="Build the dataset before reading distributions.")], {}
    missing_columns = [name for name in FEATURE_NAMES if name not in frame.columns]
    checks: list[Check] = []
    if missing_columns:
        checks.append(
            failed(
                "anomalies.missing_columns",
                "A registry feature column is absent.",
                affected_count=len(missing_columns),
                evidence={"columns": missing_columns},
                recommended_action="Regenerate the dataset with the current feature registry.",
            )
        )
    else:
        checks.append(passed("anomalies.missing_columns", "Every league feature column is present.", evidence={"features": len(FEATURE_NAMES)}))
    checks.extend(_ranges(frame))
    checks.extend(_constants(frame))
    shifts = _shifts(frame)
    if shifts["flagged_seasons"] or shifts["flagged_competitions"]:
        checks.append(
            warning(
                "anomalies.distribution_shift",
                "A season or competition mean is far from the rest of the dataset. This is a review item, not proof of a bad row.",
                affected_count=len(shifts["flagged_seasons"]) + len(shifts["flagged_competitions"]),
                evidence=shifts,
                recommended_action="Compare the season with the source scores before treating the shift as corruption.",
                severity="minor",
            )
        )
    else:
        checks.append(passed("anomalies.distribution_shift", "Season and competition means for rolling goals stay within the review threshold.", evidence=shifts))
    return checks, shifts


def _ranges(frame: pd.DataFrame) -> list[Check]:
    invalid: list[dict[str, Any]] = []
    suspicious: list[dict[str, Any]] = []
    for column in frame.columns:
        if column not in frame.columns:
            continue
        numeric = pd.to_numeric(frame[column], errors="coerce")
        if not numeric.notna().any():
            continue
        name = str(column)
        if ("days_since" in name or name.endswith("rest_days_all_comp")) and "difference" not in name:
            negative = frame.loc[numeric < INVALID_REST_DAYS, "match_id"].astype(str).tolist() if "match_id" in frame.columns else []
            if negative:
                invalid.append({"column": name, "rule": "negative_rest", "count": len(negative), "match_ids": negative[:10]})
            extreme = int((numeric > SUSPICIOUS_REST_DAYS).sum())
            if extreme:
                suspicious.append({"column": name, "rule": "rest_over_400_days", "count": extreme})
        if name.endswith("_pct") or "win_pct" in name or "win_rate" in name:
            outside = int(((numeric < 0) | (numeric > 1)).sum())
            if outside:
                invalid.append({"column": name, "rule": "percentage_out_of_range", "count": outside})
        if "sample_count" in name:
            if int((numeric < 0).sum()):
                invalid.append({"column": name, "rule": "negative_count", "count": int((numeric < 0).sum())})
            limit = _window_limit(name)
            if limit is not None and int((numeric > limit).sum()):
                invalid.append({"column": name, "rule": "count_above_window", "count": int((numeric > limit).sum()), "window": limit})
        if _nonnegative_xg(name) and int((numeric < 0).sum()):
            invalid.append({"column": name, "rule": "negative_xg", "count": int((numeric < 0).sum())})
        if _nonnegative_xg(name):
            extreme = int((numeric > SUSPICIOUS_XG).sum())
            if extreme:
                suspicious.append({"column": name, "rule": "xg_above_8", "count": extreme})
        if "avg_goals" in name:
            if int((numeric < 0).sum()):
                invalid.append({"column": name, "rule": "negative_goals", "count": int((numeric < 0).sum())})
            extreme = int((numeric > SUSPICIOUS_GOALS).sum())
            if extreme:
                suspicious.append({"column": name, "rule": "goals_above_6", "count": extreme})
    checks: list[Check] = []
    if invalid:
        checks.append(
            failed(
                "anomalies.invalid_values",
                "A feature breaks a hard range rule.",
                affected_count=sum(int(item["count"]) for item in invalid),
                evidence={"invalid": invalid[:20]},
                recommended_action="Trace the listed columns back to the source matches. Do not clip them to zero.",
            )
        )
    else:
        checks.append(passed("anomalies.invalid_values", "Rest, percentages, sample counts, goals, and xG satisfy the hard range rules."))
    if suspicious:
        checks.append(
            warning(
                "anomalies.suspicious_values",
                "Some values are extreme but not impossible. They are not classified as data errors by themselves.",
                affected_count=sum(int(item["count"]) for item in suspicious),
                evidence={"suspicious": suspicious[:20]},
                recommended_action="Review the largest values before dropping them. A long rest can be an offseason or a missing fixture.",
                severity="minor",
            )
        )
    else:
        checks.append(passed("anomalies.suspicious_values", "No configured extreme-value rule fired."))
    return checks


def _constants(frame: pd.DataFrame) -> list[Check]:
    constant: list[str] = []
    for name in FEATURE_NAMES:
        if name not in frame.columns:
            continue
        values = frame[name]
        if values.nunique(dropna=False) <= 1:
            constant.append(name)
    expected_null = [name for name in constant if name.endswith("published_overall_ppg")]
    unexpected = [name for name in constant if name not in expected_null]
    checks: list[Check] = []
    if expected_null:
        checks.append(
            warning(
                "anomalies.constant_published_ppg",
                "Published points-per-game is constant. With no usable publication timestamp the constant is null, which is the required missing-value behaviour.",
                affected_count=len(expected_null),
                evidence={"columns": expected_null, "unique_values": {name: _unique_sample(frame[name]) for name in expected_null}},
                recommended_action="Do not impute zero. Add the feature only when a snapshot is PUBLISHED with publishedAt before the cutoff.",
                severity="minor",
            )
        )
    else:
        checks.append(passed("anomalies.constant_published_ppg", "Published points-per-game is not a single constant."))
    if unexpected:
        checks.append(
            warning(
                "anomalies.constant_columns",
                "A feature other than published points-per-game has only one distinct value.",
                affected_count=len(unexpected),
                evidence={"columns": unexpected},
                recommended_action="Confirm the column is intentionally constant before using it in a model.",
            )
        )
    else:
        checks.append(passed("anomalies.constant_columns", "League features other than published points-per-game are not constant."))
    return checks


def _shifts(frame: pd.DataFrame) -> dict[str, Any]:
    column = "home_avg_goals_scored_last_5"
    if column not in frame.columns:
        return {"flagged_seasons": [], "flagged_competitions": [], "column": column}
    numeric = pd.to_numeric(frame[column], errors="coerce")
    overall = float(numeric.mean())
    seasons = _group_means(frame, numeric, "season_name")
    competitions = _group_means(frame, numeric, "competition_name")
    return {
        "column": column,
        "overall_mean": overall,
        "season_means": seasons,
        "competition_means": competitions,
        "flagged_seasons": [row for row in seasons if abs(row["mean"] - overall) > 1.0],
        "flagged_competitions": [row for row in competitions if abs(row["mean"] - overall) > 0.8],
    }


def _group_means(frame: pd.DataFrame, numeric: pd.Series, column: str) -> list[dict[str, Any]]:
    if column not in frame.columns:
        return []
    rows: list[dict[str, Any]] = []
    for name, index in frame.groupby(frame[column].astype(str), sort=True).groups.items():
        values = numeric.loc[index].dropna()
        if values.empty:
            continue
        rows.append({"name": str(name), "matches": int(len(values)), "mean": float(values.mean())})
    return rows


def _nonnegative_xg(name: str) -> bool:
    if "difference" in name or "sample" in name:
        return False
    return "xg" in name


def _window_limit(name: str) -> int | None:
    if "last_3" in name:
        return 3
    if "last_5" in name:
        return 5
    if "last_10" in name:
        return 10
    return None


def _unique_sample(values: pd.Series) -> list[Any]:
    sample = values.drop_duplicates().head(3).tolist()
    return [None if pd.isna(value) else value for value in sample]


def infinite_count(frame: pd.DataFrame) -> int:
    numeric = frame.select_dtypes(include=[np.number])
    if numeric.empty:
        return 0
    return int(np.isinf(numeric.to_numpy(dtype=float)).sum())
