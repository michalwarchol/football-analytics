"""Dataset A/B/C alignment and the explanation of matches left out of the labels."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.audit.checks import Check, failed, not_checked, passed, sample_ids, warning
from football_analytics_ml.audit.classify import classify_exclusion
from football_analytics_ml.data.schemas import MatchRecord
from football_analytics_ml.dataset.validation import validate_match_frame
from football_analytics_ml.features.point_in_time import label_blocker
from football_analytics_ml.features.registry import (
    DATASET_VERSION,
    FEATURE_NAMES,
    FEATURE_SCHEMA_VERSION,
    IDENTIFIER_COLUMNS,
    TARGET_COLUMNS,
)
from football_analytics_ml.features.cross_registry import (
    CROSS_ELO_FEATURE_NAMES,
    PERFORMANCE_FEATURE_NAMES,
    SCHEDULE_FEATURE_NAMES,
)
from football_analytics_ml.features.validation import validate_training_frame

IDENTITY = (
    "match_id",
    "home_team_id",
    "away_team_id",
    "kickoff_time",
    "prediction_cutoff",
    "home_goals",
    "away_goals",
    "match_result",
)
VARIANTS = {
    "A": "variant_a_league_only.parquet",
    "B": "variant_b_league_schedule.parquet",
    "C": "variant_c_full_context.parquet",
}


def audit_datasets(
    matches: list[MatchRecord], dataset_dir: Path
) -> tuple[list[Check], dict[str, Any], dict[str, pd.DataFrame]]:
    frames, metadata, missing = _read_variants(dataset_dir)
    if missing:
        return (
            [
                not_checked(
                    "dataset.variants_present",
                    "One or more dataset variants are missing, so alignment was not checked.",
                    critical=True,
                    evidence={"missing": missing, "directory": str(dataset_dir)},
                )
            ],
            {"missing": missing},
            {},
        )
    checks: list[Check] = [passed("dataset.variants_present", "Variants A, B, and C are on disk.", evidence={"rows": {name: len(frame) for name, frame in frames.items()}})]
    checks.extend(_shape(frames, metadata))
    checks.extend(_alignment(frames))
    exclusions = _exclusions(matches, frames["A"], metadata)
    checks.extend(exclusions["checks"])
    payload = {
        "metadata": metadata,
        "shapes": {name: {"rows": int(len(frame)), "columns": int(frame.shape[1])} for name, frame in frames.items()},
        "exclusions": exclusions["rows"],
        "exclusion_summary": exclusions["summary"],
    }
    return checks, payload, frames


def _read_variants(dataset_dir: Path) -> tuple[dict[str, pd.DataFrame], dict[str, Any], list[str]]:
    missing = [name for name, filename in VARIANTS.items() if not (dataset_dir / filename).is_file()]
    metadata_path = dataset_dir / "dataset_metadata.json"
    if not metadata_path.is_file():
        missing.append("dataset_metadata.json")
    if missing:
        return {}, {}, missing
    frames = {name: pd.read_parquet(dataset_dir / filename) for name, filename in VARIANTS.items()}
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    return frames, metadata, []


def _shape(frames: dict[str, pd.DataFrame], metadata: dict[str, Any]) -> list[Check]:
    checks: list[Check] = []
    expected = {
        "A": len(IDENTIFIER_COLUMNS) + len(FEATURE_NAMES) + len(TARGET_COLUMNS),
        "B": len(IDENTIFIER_COLUMNS) + len(FEATURE_NAMES) + len(SCHEDULE_FEATURE_NAMES) + len(TARGET_COLUMNS),
        "C": len(IDENTIFIER_COLUMNS)
        + len(FEATURE_NAMES)
        + len(SCHEDULE_FEATURE_NAMES)
        + len(PERFORMANCE_FEATURE_NAMES)
        + len(CROSS_ELO_FEATURE_NAMES)
        + len(TARGET_COLUMNS),
    }
    problems: list[str] = []
    for name, frame in frames.items():
        if int(frame.shape[1]) != expected[name]:
            problems.append(f"{name} has {frame.shape[1]} columns, expected {expected[name]}")
        if frame["match_id"].duplicated().any():
            problems.append(f"{name} has duplicate match ids")
        numeric = frame.select_dtypes(include=[np.number])
        if np.isinf(numeric.to_numpy(dtype=float)).any():
            problems.append(f"{name} contains an infinite value")
    report = validate_match_frame(frames["A"])
    temporal = validate_training_frame(frames["A"], cutoff_hours=float(metadata.get("cutoff_hours", 24.0)))
    failed_temporal = [item.name for item in temporal if not item.passed]
    if problems or not report.valid or failed_temporal:
        checks.append(
            failed(
                "dataset.shape",
                "A dataset variant failed a structural check.",
                affected_count=len(problems) + len(report.errors) + len(failed_temporal),
                evidence={"problems": problems, "frame_errors": report.errors, "temporal": failed_temporal},
                recommended_action="Regenerate the variants in a new directory and compare them before replacing the current files.",
            )
        )
    else:
        checks.append(
            passed(
                "dataset.shape",
                "Variants have the registry column counts, unique match ids, finite numbers, and a valid league frame.",
                evidence={"columns": expected, "temporal_checks": len(temporal)},
            )
        )
    schema_ok = (
        metadata.get("league_feature_schema_version") == FEATURE_SCHEMA_VERSION
        and metadata.get("league_dataset_version") == DATASET_VERSION
        and metadata.get("feature_set") == "cross_competition_v1"
    )
    if schema_ok:
        checks.append(
            passed(
                "dataset.metadata_versions",
                "Dataset metadata names the current league feature schema, dataset version, and cross-competition feature set.",
                evidence={
                    "feature_schema_version": metadata.get("league_feature_schema_version"),
                    "dataset_version": metadata.get("league_dataset_version"),
                    "cutoff_hours": metadata.get("cutoff_hours"),
                    "result_availability_delay_hours": metadata.get("result_availability_delay_hours"),
                },
            )
        )
    else:
        checks.append(
            warning(
                "dataset.metadata_versions",
                "Dataset metadata does not match the feature registry versions in the current code.",
                evidence={
                    "metadata": {
                        "schema": metadata.get("league_feature_schema_version"),
                        "dataset": metadata.get("league_dataset_version"),
                        "feature_set": metadata.get("feature_set"),
                    },
                    "code": {"schema": FEATURE_SCHEMA_VERSION, "dataset": DATASET_VERSION},
                },
                recommended_action="Confirm the parquet files were built by this revision before using them for Phase 4.",
            )
        )
    return checks


def _alignment(frames: dict[str, pd.DataFrame]) -> list[Check]:
    checks: list[Check] = []
    base_ids = frames["A"]["match_id"].astype(str).tolist()
    id_mismatch = {
        name: frames[name]["match_id"].astype(str).tolist() != base_ids for name in ("B", "C")
    }
    if any(id_mismatch.values()):
        checks.append(
            failed(
                "dataset.target_ids",
                "Variants A, B, and C do not contain the same target matches in the same order.",
                affected_count=sum(int(value) for value in id_mismatch.values()),
                evidence={"mismatch": id_mismatch, "rows": {name: len(frame) for name, frame in frames.items()}},
                recommended_action="Rebuild the three variants together. Do not train on a subset that the others do not contain.",
            )
        )
    else:
        checks.append(passed("dataset.target_ids", "Variants A, B, and C contain the same target match ids in the same order.", evidence={"rows": len(base_ids)}))
    identity_problems = _column_mismatches(frames, IDENTITY)
    if identity_problems:
        checks.append(
            failed(
                "dataset.identity_columns",
                "Home team, away team, kickoff, cutoff, score, or result differs between variants.",
                affected_count=len(identity_problems),
                record_ids=sample_ids([item["match_id"] for item in identity_problems]),
                evidence={"mismatches": identity_problems[:20]},
                recommended_action="Do not overwrite the files. Rebuild from the database and inspect the listed matches.",
            )
        )
    else:
        checks.append(passed("dataset.identity_columns", "Identity columns and labels agree across A, B, and C."))
    feature_problems = _column_mismatches(frames, FEATURE_NAMES)
    if feature_problems:
        checks.append(
            failed(
                "dataset.league_features",
                "A league-only feature differs between variants.",
                affected_count=len(feature_problems),
                record_ids=sample_ids([item["match_id"] for item in feature_problems]),
                evidence={"mismatches": feature_problems[:20]},
                recommended_action="League-only columns must stay identical when schedule and cup context are added.",
            )
        )
    else:
        checks.append(passed("dataset.league_features", "League-only feature values are identical across A, B, and C.", evidence={"features": len(FEATURE_NAMES)}))
    return checks


def _column_mismatches(frames: dict[str, pd.DataFrame], columns: tuple[str, ...]) -> list[dict[str, Any]]:
    problems: list[dict[str, Any]] = []
    left = frames["A"].reset_index(drop=True)
    for name in ("B", "C"):
        right = frames[name].reset_index(drop=True)
        if len(left) != len(right):
            return [{"match_id": "*", "variant": name, "column": "*", "reason": "row count differs"}]
        for column in columns:
            if column not in left.columns or column not in right.columns:
                problems.append({"match_id": "*", "variant": name, "column": column, "reason": "column missing"})
                continue
            unequal = _unequal_mask(left[column], right[column])
            for index in np.flatnonzero(unequal)[:10]:
                problems.append(
                    {
                        "match_id": str(left.loc[index, "match_id"]),
                        "variant": name,
                        "column": column,
                        "left": left.loc[index, column],
                        "right": right.loc[index, column],
                    }
                )
    return problems


def _unequal_mask(left: pd.Series, right: pd.Series) -> np.ndarray:
    if pd.api.types.is_datetime64_any_dtype(left) or pd.api.types.is_datetime64_any_dtype(right):
        left_time = pd.to_datetime(left, utc=True)
        right_time = pd.to_datetime(right, utc=True)
        equal = left_time.eq(right_time) | (left_time.isna() & right_time.isna())
        return (~equal).to_numpy()
    if pd.api.types.is_numeric_dtype(left) or pd.api.types.is_numeric_dtype(right):
        left_num = pd.to_numeric(left, errors="coerce").astype("float64")
        right_num = pd.to_numeric(right, errors="coerce").astype("float64")
        both_missing = left_num.isna() & right_num.isna()
        gap = left_num.sub(right_num).abs()
        return (~both_missing & gap.fillna(np.inf).gt(1e-8)).to_numpy()
    left_text = left.astype(str)
    right_text = right.astype(str)
    return (left_text != right_text).to_numpy()


def _exclusions(matches: list[MatchRecord], league: pd.DataFrame, metadata: dict[str, Any]) -> dict[str, Any]:
    target_ids = set(metadata.get("target_competition_ids") or [])
    league_matches = [match for match in matches if match.competition_id in target_ids or _is_domestic_league(match)]
    if target_ids:
        league_matches = [match for match in matches if match.competition_id in target_ids]
    dataset_ids = set(league["match_id"].astype(str))
    rows: list[dict[str, Any]] = []
    for match in league_matches:
        if match.match_id in dataset_ids:
            continue
        reason = label_blocker(match) or "unexplained"
        classification, explanation = classify_exclusion(reason, match.status)
        rows.append(
            {
                "match_id": match.match_id,
                "competition": match.competition_name,
                "season": match.season_name,
                "kickoff": match.kickoff_time.isoformat(),
                "status": match.status,
                "kickoff_precision": match.kickoff_precision,
                "reason": reason,
                "classification": classification,
                "explanation": explanation,
            }
        )
    in_dataset_missing_from_db = sorted(dataset_ids - {match.match_id for match in league_matches})
    summary: dict[str, int] = {}
    for row in rows:
        summary[row["classification"]] = summary.get(row["classification"], 0) + 1
    checks: list[Check] = []
    unexpected = [row for row in rows if row["classification"] == "Unexpected"] + [
        {"match_id": match_id, "classification": "Unexpected", "reason": "dataset_match_missing_from_database"}
        for match_id in in_dataset_missing_from_db
    ]
    if unexpected:
        checks.append(
            failed(
                "dataset.exclusions_explained",
                "A league match is outside the dataset without a defined reason, or a dataset match is no longer in the database.",
                affected_count=len(unexpected),
                record_ids=sample_ids([row["match_id"] for row in unexpected]),
                evidence={"rows": unexpected[:20]},
                recommended_action="Explain or restore the match before Phase 4. Do not drop it silently.",
            )
        )
    else:
        checks.append(
            passed(
                "dataset.exclusions_explained",
                "Every domestic-league match that is absent from variant A has a classified reason.",
                evidence={
                    "league_matches": len(league_matches),
                    "dataset_matches": len(dataset_ids),
                    "excluded": len(rows),
                    "by_classification": summary,
                    "by_reason": _count(rows, "reason"),
                },
            )
        )
    quality = [row for row in rows if row["classification"] == "Data quality issue"]
    if quality:
        checks.append(
            warning(
                "dataset.exclusion_quality",
                "Some exclusions are data-quality problems rather than unfinished fixtures.",
                affected_count=len(quality),
                record_ids=[row["match_id"] for row in quality[:15]],
                evidence={"rows": quality[:20]},
                recommended_action="Repair the source rows before treating the exclusion list as purely expected.",
            )
        )
    else:
        checks.append(
            passed(
                "dataset.exclusion_quality",
                "The current exclusions are expected unfinished fixtures or an explicit scope rule, not invalid scores.",
                evidence={"by_status": _count(rows, "status")},
            )
        )
    return {"checks": checks, "rows": rows, "summary": summary}


def _is_domestic_league(match: MatchRecord) -> bool:
    return match.competition_category in {None, "DOMESTIC_LEAGUE"} and match.competition_id != ""


def _count(rows: list[dict[str, Any]], key: str) -> dict[str, int]:
    counts: dict[str, int] = {}
    for row in rows:
        counts[str(row[key])] = counts.get(str(row[key]), 0) + 1
    return dict(sorted(counts.items()))
