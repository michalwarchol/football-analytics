"""Train context-aware models without replacing Phase 3 artifacts.

When no cup matches are in the dataset, this command records readiness and
does not publish a performance comparison.
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

from football_analytics_ml.cli.paths import ML_ROOT
from football_analytics_ml.evaluation.ablation import run_ablation
from football_analytics_ml.evaluation.protocol import development_mask
from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.models.context_dixon_coles import ContextDixonColesModel
from football_analytics_ml.models.context_logistic import ContextLogisticModel
from football_analytics_ml.models.context_poisson import ContextPoissonModel

PHASE3_COMPARISON = ML_ROOT / "artifacts" / "reports" / "comparison.json"
DEFAULT_DATASET = ML_ROOT / "data" / "processed" / "cross-competition"
DEFAULT_OUTPUT = ML_ROOT / "artifacts" / "cross-competition"


def main() -> None:
    dataset_dir = Path(os.environ.get("CROSS_COMPETITION_DATASET", DEFAULT_DATASET))
    output = Path(os.environ.get("CROSS_COMPETITION_ARTIFACTS", DEFAULT_OUTPUT))
    output.mkdir(parents=True, exist_ok=True)
    _record_phase3_baseline(output)
    metadata_path = dataset_dir / "dataset_metadata.json"
    if not metadata_path.exists():
        _write_readiness(output, "dataset_missing", "Build the cross-competition dataset before training.")
        print(json.dumps({"status": "dataset_missing", "output": str(output)}, indent=2))
        return
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    if int(metadata.get("context_cup_matches", 0)) == 0:
        _write_readiness(
            output,
            "cup_history_not_imported",
            "The dataset has no domestic or European cup matches. Context models were not scored as evidence of a cup-context improvement.",
            metadata,
        )
        print(json.dumps({"status": "cup_history_not_imported", "output": str(output)}, indent=2))
        return
    frame = pd.read_parquet(dataset_dir / "variant_c_full_context.parquet")
    development = frame.loc[development_mask(frame, datetime.now(timezone.utc).date())].copy()
    ablation = run_ablation(development, min_train_seasons=4)
    (output / "ablation.json").write_text(json.dumps(ablation, indent=2) + "\n", encoding="utf-8")
    report = _fit_context_models(development)
    (output / "context_models.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    _write_readiness(
        output,
        "cup_history_imported",
        "The dataset metadata reports cup matches. Context models were fit on development seasons only.",
        metadata,
    )
    print(json.dumps({"status": "trained", "output": str(output), "development_rows": int(len(development))}, indent=2))


def _fit_context_models(frame: pd.DataFrame) -> dict[str, object]:
    seasons = sorted(frame["season_name"].astype(str).unique())
    if len(seasons) < 3:
        return {"status": "insufficient_seasons", "seasons": seasons}
    train = frame[frame["season_name"].astype(str).isin(seasons[:-1])]
    validation = frame[frame["season_name"].astype(str) == seasons[-1]]
    logistic_features = [
        "elo_difference",
        "rest_days_difference_all_comp",
        "matches_last_7_difference_all_comp",
    ]
    poisson_features = ["rest_days_difference_all_comp", "home_matches_last_7_all_comp", "away_matches_last_7_all_comp"]
    logistic = ContextLogisticModel(logistic_features)
    logistic.fit(train.dropna(subset=logistic_features))
    logistic_rows = validation.dropna(subset=logistic_features)
    logistic_predictions = logistic.predict(logistic_rows)
    poisson = ContextPoissonModel(poisson_features)
    poisson.fit(train.dropna(subset=poisson_features))
    poisson_rows = validation.dropna(subset=poisson_features)
    poisson_predictions = poisson.predict(poisson_rows)
    dixon = ContextDixonColesModel(poisson_features)
    dixon.fit(train.dropna(subset=poisson_features))
    dixon_predictions = dixon.predict(poisson_rows)
    return {
        "status": "development_validation_only",
        "held_out_seasons_excluded": ["2024/2025", "2025/2026"],
        "validation_season": seasons[-1],
        "models": [
            _score("context_logistic", logistic_predictions, logistic_rows),
            _score("context_poisson", poisson_predictions, poisson_rows),
            {
                **_score("context_dixon_coles", dixon_predictions, poisson_rows),
                "context_applied": dixon.parameters().get("context_applied"),
            },
        ],
    }


def _score(name: str, predictions: list, frame: pd.DataFrame) -> dict[str, object]:
    loss = multiclass_log_loss(predictions, frame["match_result"])
    brier = multiclass_brier_score(predictions, frame["match_result"])
    return {"model": name, "matches": int(len(frame)), "log_loss": loss["log_loss"], "brier_score": brier}


def _record_phase3_baseline(output: Path) -> None:
    if not PHASE3_COMPARISON.exists():
        return
    comparison = json.loads(PHASE3_COMPARISON.read_text(encoding="utf-8"))
    baseline = {
        "source": str(PHASE3_COMPARISON),
        "note": "Phase 3 already published validation and test metrics. That test period is an exposed holdout for later cup comparisons.",
        "ranking_metric": comparison.get("ranking_metric"),
        "test_used_for_ranking": comparison.get("test_used_for_ranking"),
        "models": [
            {
                "model": row.get("model"),
                "validation_log_loss": row.get("validation_log_loss"),
                "validation_brier_score": row.get("validation_brier_score"),
                "test_log_loss": row.get("test_log_loss"),
                "test_brier_score": row.get("test_brier_score"),
                "validation_matches": row.get("validation_matches"),
                "test_matches": row.get("test_matches"),
            }
            for row in comparison.get("models", [])
        ],
    }
    (output / "phase3-baseline.json").write_text(json.dumps(baseline, indent=2) + "\n", encoding="utf-8")


def _write_readiness(output: Path, status: str, reason: str, metadata: dict[str, object] | None = None) -> None:
    from datetime import datetime, timezone

    payload = {
        "status": status,
        "reason": reason,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "dataset_fingerprint": None if metadata is None else metadata.get("fingerprint"),
        "feature_schema_version": None if metadata is None else metadata.get("league_feature_schema_version"),
        "dataset_version": None if metadata is None else metadata.get("league_dataset_version"),
        "context_cup_matches": None if metadata is None else metadata.get("context_cup_matches"),
        "phase3_artifacts_preserved": True,
        "predictive_improvement_claimed": False,
    }
    (output / "readiness.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
