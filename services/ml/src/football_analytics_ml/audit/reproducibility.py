"""Rebuild datasets in a temporary directory and reload saved models.

Existing parquet files and model artifacts are hashed before and after. A
content match does not require byte-identical Parquet metadata.
"""

from __future__ import annotations

import hashlib
import json
import tempfile
from pathlib import Path
from typing import Any

import pandas as pd

from football_analytics_ml.audit.checks import Check, failed, not_checked, passed, warning
from football_analytics_ml.audit.load import World
from football_analytics_ml.dataset.variants import CrossCompetitionConfig, _fingerprint, build_dataset_variants
from football_analytics_ml.features.registry import FEATURE_NAMES, TARGET_COLUMNS
from football_analytics_ml.models.base import OutcomeProbabilities
from football_analytics_ml.models.serialization import load_model

VARIANT_FILES = {
    "A": "variant_a_league_only.parquet",
    "B": "variant_b_league_schedule.parquet",
    "C": "variant_c_full_context.parquet",
}
RELOAD_MODELS = ("historical_baseline", "elo_baseline", "poisson")
PROBABILITY_TOLERANCE = 1e-6


def audit_dataset_reproducibility(world: World, dataset_dir: Path, metadata: dict[str, Any]) -> tuple[list[Check], dict[str, Any]]:
    if not dataset_dir.is_dir():
        return [not_checked("reproducibility.dataset", "The cross-competition dataset directory is missing.", critical=True)], {}
    before = _hashes(dataset_dir)
    config = CrossCompetitionConfig(
        target_competition_ids=frozenset(metadata.get("target_competition_ids") or []),
        context_categories=frozenset(metadata.get("context_categories") or []),
        cutoff_hours=float(metadata.get("cutoff_hours", 24.0)),
        result_availability_delay_hours=float(metadata.get("result_availability_delay_hours", 3.0)),
    )
    if not config.target_competition_ids:
        return [not_checked("reproducibility.dataset", "Dataset metadata has no target competitions.", critical=True)], {}
    generated = pd.Timestamp("2026-01-01T00:00:00Z").to_pydatetime()
    rebuilt = build_dataset_variants(
        world.matches,
        world.statistics,
        world.snapshots,
        config,
        generated_at=generated,
    )
    with tempfile.TemporaryDirectory(prefix="football-audit-") as temporary:
        temp_dir = Path(temporary)
        rebuilt.league_only.to_parquet(temp_dir / VARIANT_FILES["A"], index=False)
        rebuilt.league_schedule.to_parquet(temp_dir / VARIANT_FILES["B"], index=False)
        rebuilt.full_context.to_parquet(temp_dir / VARIANT_FILES["C"], index=False)
        temp_hashes = _hashes(temp_dir)
        comparisons = {
            "A": _compare_frames(pd.read_parquet(dataset_dir / VARIANT_FILES["A"]), rebuilt.league_only),
            "B": _compare_frames(pd.read_parquet(dataset_dir / VARIANT_FILES["B"]), rebuilt.league_schedule),
            "C": _compare_frames(pd.read_parquet(dataset_dir / VARIANT_FILES["C"]), rebuilt.full_context),
        }
        del temp_hashes
    after = _hashes(dataset_dir)
    preserved = before == after
    payload = {
        "comparisons": comparisons,
        "existing_hashes_unchanged": preserved,
        "byte_identical_parquet_required": False,
        "rebuild_fingerprint": _fingerprint(rebuilt.full_context),
        "stored_fingerprint": metadata.get("fingerprint"),
        "snapshots_loaded": world.usable_published_snapshots,
    }
    checks: list[Check] = []
    if not preserved:
        checks.append(
            failed(
                "reproducibility.artifacts_preserved",
                "Existing dataset file hashes changed while the audit was running.",
                evidence={"before": before, "after": after},
                recommended_action="Restore the dataset files. The audit is supposed to write only under artifacts/audit and a temporary directory.",
            )
        )
    else:
        checks.append(passed("reproducibility.artifacts_preserved", "Existing dataset file hashes were unchanged.", evidence={"files": list(before)}))
    mismatched = {name: item for name, item in comparisons.items() if not item["matches"]}
    if mismatched:
        checks.append(
            failed(
                "reproducibility.dataset",
                "A rebuilt dataset does not match the stored variant after canonical sorting.",
                affected_count=len(mismatched),
                evidence={"variants": mismatched},
                recommended_action="Do not overwrite the stored variants. Investigate the difference before Phase 4 training.",
            )
        )
    else:
        checks.append(
            passed(
                "reproducibility.dataset",
                "Rebuilt variants match the stored match ids, order, features, and targets. Parquet bytes were not required to match.",
                evidence={"variants": {name: {"rows": item["rows"]} for name, item in comparisons.items()}},
            )
        )
    return checks, payload


def audit_model_reproducibility(dataset_path: Path, artifact_dir: Path) -> tuple[list[Check], dict[str, Any]]:
    if not dataset_path.is_file():
        return [not_checked("reproducibility.model_predictions", "The Phase 3 dataset is missing.", critical=False)], {}
    frame = pd.read_parquet(dataset_path)
    before = {
        str(path.relative_to(artifact_dir)): _file_hash(path)
        for path in (artifact_dir / "models").glob("*/model.json")
    }
    results: list[dict[str, Any]] = []
    mismatches = 0
    for name in RELOAD_MODELS:
        model_path = artifact_dir / "models" / name / "model.json"
        prediction_path = artifact_dir / "predictions" / f"{name}_test.json"
        if not model_path.is_file() or not prediction_path.is_file():
            results.append({"model": name, "status": "NOT_CHECKED", "reason": "artifact missing"})
            continue
        stored = json.loads(prediction_path.read_text(encoding="utf-8"))["predictions"]
        by_id = {str(item["matchId"]): item for item in stored}
        sample = frame.loc[frame["match_id"].astype(str).isin(by_id)].sort_values(["kickoff_time", "match_id"]).head(12)
        model = load_model(model_path)
        fresh = model.predict(sample)
        model_mismatches = []
        for prediction, row in zip(fresh, sample.itertuples(index=False), strict=True):
            saved = by_id[str(row.match_id)]["probabilities"]
            actual = prediction.probabilities
            if not _same_probabilities(actual, saved):
                model_mismatches.append(str(row.match_id))
        mismatches += len(model_mismatches)
        results.append({"model": name, "sample": int(len(sample)), "mismatches": model_mismatches})
    after = {
        str(path.relative_to(artifact_dir)): _file_hash(path)
        for path in (artifact_dir / "models").glob("*/model.json")
    }
    checks: list[Check] = []
    if before != after:
        checks.append(
            failed(
                "reproducibility.model_artifacts_preserved",
                "Model artifact hashes changed during the reload check.",
                evidence={"before": before, "after": after},
                recommended_action="Restore the model JSON files. Reloading must not rewrite them.",
            )
        )
    else:
        checks.append(passed("reproducibility.model_artifacts_preserved", "Model artifact hashes were unchanged."))
    if any(item.get("status") == "NOT_CHECKED" for item in results):
        checks.append(
            not_checked(
                "reproducibility.model_predictions",
                "At least one model artifact could not be reloaded.",
                critical=False,
                evidence={"models": results},
            )
        )
    elif mismatches:
        checks.append(
            failed(
                "reproducibility.model_predictions",
                "Reloading a saved model and predicting the same rows did not reproduce the stored probabilities.",
                affected_count=mismatches,
                evidence={"models": results},
                recommended_action="Do not retrain in this audit. Compare the artifact parameters with the prediction file.",
            )
        )
    else:
        checks.append(
            passed(
                "reproducibility.model_predictions",
                "Historical baseline, Elo, and Poisson probabilities were reproduced from saved parameters on a fixed sample.",
                evidence={"models": results, "retrained": False},
            )
        )
    return checks, {"models": results, "retrained": False}


def _compare_frames(stored: pd.DataFrame, rebuilt: pd.DataFrame) -> dict[str, Any]:
    left = stored.sort_values(["kickoff_time", "match_id"], kind="mergesort").reset_index(drop=True)
    right = rebuilt.sort_values(["kickoff_time", "match_id"], kind="mergesort").reset_index(drop=True)
    same_ids = left["match_id"].astype(str).tolist() == right["match_id"].astype(str).tolist()
    columns = [column for column in [*FEATURE_NAMES, *TARGET_COLUMNS] if column in left.columns and column in right.columns]
    mismatched_columns: list[str] = []
    if same_ids and len(left) == len(right):
        for column in columns:
            a = pd.to_numeric(left[column], errors="coerce").astype("float64") if column != "match_result" else left[column].astype(str)
            b = pd.to_numeric(right[column], errors="coerce").astype("float64") if column != "match_result" else right[column].astype(str)
            if column == "match_result":
                if not a.equals(b):
                    mismatched_columns.append(column)
                continue
            null_mismatch = a.isna() != b.isna()
            value_gap = a.sub(b).abs().gt(1e-6)
            different = null_mismatch | value_gap.fillna(False)
            if bool(different.fillna(False).any()):
                mismatched_columns.append(column)
    return {
        "matches": same_ids and not mismatched_columns and len(left) == len(right),
        "rows": int(len(left)),
        "same_ids_and_order": same_ids,
        "mismatched_columns": mismatched_columns[:20],
    }


def _same_probabilities(actual: OutcomeProbabilities, saved: dict[str, Any]) -> bool:
    pairs = (
        (actual.home_win, saved.get("homeWin")),
        (actual.draw, saved.get("draw")),
        (actual.away_win, saved.get("awayWin")),
    )
    for left, right in pairs:
        if right is None or abs(float(left) - float(right)) > PROBABILITY_TOLERANCE:
            return False
    return True


def _hashes(directory: Path) -> dict[str, str]:
    return {name: _file_hash(directory / filename) for name, filename in VARIANT_FILES.items() if (directory / filename).is_file()}


def _file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()
