"""Load aligned dataset variants and confirm the context-model fingerprint."""

from __future__ import annotations

import json
from pathlib import Path

import pandas as pd

from football_analytics_ml.cli.paths import ML_ROOT
from football_analytics_ml.features.cross_registry import (
    PERFORMANCE_FEATURE_NAMES,
    SCHEDULE_FEATURE_NAMES,
    VARIANT_C_FEATURES,
)
from football_analytics_ml.features.registry import FEATURE_NAMES, FEATURE_SCHEMA_VERSION

VARIANT_FILES = {
    "A": "variant_a_league_only.parquet",
    "B": "variant_b_league_schedule.parquet",
    "C": "variant_c_full_context.parquet",
}

REST_FEATURES: tuple[str, ...] = (
    "home_rest_days_all_comp",
    "away_rest_days_all_comp",
    "rest_days_difference_all_comp",
)
CONGESTION_FEATURES: tuple[str, ...] = (
    "home_matches_last_7_all_comp",
    "away_matches_last_7_all_comp",
    "matches_last_7_difference_all_comp",
    "home_matches_last_14_all_comp",
    "away_matches_last_14_all_comp",
    "matches_last_14_difference_all_comp",
    "home_matches_last_10_days_all_comp",
    "away_matches_last_10_days_all_comp",
    "home_short_rest_matches_last_10",
    "away_short_rest_matches_last_10",
    "short_rest_difference_all_comp",
)
CUP_PERFORMANCE_FEATURES: tuple[str, ...] = (
    "home_recent_cup_win_rate",
    "away_recent_cup_win_rate",
    "home_cup_result_sample_count",
    "away_cup_result_sample_count",
    "home_goals_last_5_all_comp",
    "away_goals_last_5_all_comp",
    "home_goals_conceded_last_5_all_comp",
    "away_goals_conceded_last_5_all_comp",
    "home_form_last_5_all_comp",
    "away_form_last_5_all_comp",
    "home_form_last_10_all_comp",
    "away_form_last_10_all_comp",
)


def feature_columns_for_variant(variant: str) -> list[str]:
    if variant == "A":
        extra: tuple[str, ...] = ()
    elif variant == "B":
        extra = SCHEDULE_FEATURE_NAMES
    elif variant == "C":
        extra = VARIANT_C_FEATURES
    else:
        raise ValueError(f"unknown dataset variant {variant}")
    columns = [*FEATURE_NAMES, *extra]
    if len(columns) != len(set(columns)):
        raise RuntimeError("league and cross-competition feature names overlap")
    return columns


def ablation_column_sets(frame: pd.DataFrame) -> dict[str, list[str]]:
    """League features plus one cross-competition group.

    Complete schedule is variant B. Full context is variant C. The other groups
    add only the named columns, so a rest comparison does not also add cup form.
    """
    league = [name for name in FEATURE_NAMES if name in frame.columns]
    present = set(frame.columns)

    def plus(extra: tuple[str, ...]) -> list[str]:
        return league + [name for name in extra if name in present]

    return {
        "league_only": league,
        "league_plus_rest": plus(REST_FEATURES),
        "league_plus_congestion": plus(CONGESTION_FEATURES),
        "league_plus_schedule": plus(SCHEDULE_FEATURE_NAMES),
        "league_plus_cup_performance": plus(CUP_PERFORMANCE_FEATURES),
        "full_context": plus(VARIANT_C_FEATURES),
    }


def load_variants(dataset_dir: Path) -> tuple[dict[str, pd.DataFrame], dict[str, object]]:
    metadata_path = dataset_dir / "dataset_metadata.json"
    if not metadata_path.is_file():
        raise FileNotFoundError(f"dataset metadata is missing: {metadata_path}")
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    frames = {variant: pd.read_parquet(dataset_dir / filename) for variant, filename in VARIANT_FILES.items()}
    assert_aligned(frames)
    if metadata.get("league_feature_schema_version") not in (None, FEATURE_SCHEMA_VERSION):
        raise ValueError("dataset feature schema does not match the code registry")
    return frames, metadata


def assert_aligned(frames: dict[str, pd.DataFrame]) -> None:
    if set(frames) != {"A", "B", "C"}:
        raise ValueError("variants A, B, and C are required")
    anchor = frames["A"]
    for variant, frame in frames.items():
        if len(frame) != len(anchor):
            raise ValueError(f"variant {variant} has a different number of rows")
        for column in ("match_id", "prediction_cutoff", "match_result", "season_name", "kickoff_time"):
            if frame[column].astype(str).tolist() != anchor[column].astype(str).tolist():
                raise ValueError(f"variant {variant} is not aligned on {column}")
        if frame["match_result"].isna().any():
            raise ValueError(f"variant {variant} has a null match result")
        if frame["match_id"].astype(str).duplicated().any():
            raise ValueError(f"variant {variant} repeats a match id")


def context_fingerprint_status(dataset_fingerprint: str) -> dict[str, object]:
    """Compare the stored context evaluation with the current dataset.

    A match means the context models were fit after the cup import that
    produced this fingerprint. Phase 3 statistical artifacts are not read
    as a fingerprint source and are not rewritten.
    """
    readiness_path = ML_ROOT / "artifacts" / "cross-competition" / "readiness.json"
    if not readiness_path.is_file():
        return {
            "matches_current_dataset": False,
            "reason": "cross-competition readiness file is missing",
            "dataset_fingerprint": dataset_fingerprint,
            "readiness_fingerprint": None,
        }
    readiness = json.loads(readiness_path.read_text(encoding="utf-8"))
    stored = readiness.get("dataset_fingerprint")
    return {
        "matches_current_dataset": stored == dataset_fingerprint,
        "reason": (
            "Context evaluation fingerprint matches the current cross-competition dataset."
            if stored == dataset_fingerprint
            else "Context evaluation fingerprint does not match the current dataset."
        ),
        "dataset_fingerprint": dataset_fingerprint,
        "readiness_fingerprint": stored,
        "readiness_status": readiness.get("status"),
        "context_cup_matches": readiness.get("context_cup_matches"),
        "phase3_artifacts_preserved": True,
    }


def performance_feature_names() -> tuple[str, ...]:
    return PERFORMANCE_FEATURE_NAMES
