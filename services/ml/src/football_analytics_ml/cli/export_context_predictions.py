"""Fit context models in memory and store one prediction per validation fixture.

Phase 3 model files and the previous context JSON reports are not replaced.
The stale cup-history readiness file is rewritten with the current dataset facts.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

from football_analytics_ml.cli.paths import ML_ROOT
from football_analytics_ml.evaluation.prediction_ledger import write_prediction_ledger
from football_analytics_ml.evaluation.protocol import development_mask
from football_analytics_ml.features.registry import DATASET_VERSION, FEATURE_SCHEMA_VERSION
from football_analytics_ml.models.context_dixon_coles import ContextDixonColesModel
from football_analytics_ml.models.context_logistic import ContextLogisticModel
from football_analytics_ml.models.context_poisson import ContextPoissonModel

DATASET_DIR = ML_ROOT / "data" / "processed" / "cross-competition"
OUTPUT_DIR = ML_ROOT / "artifacts" / "cross-competition"
PRESERVED = (
    OUTPUT_DIR / "context_models.json",
    OUTPUT_DIR / "ablation.json",
    OUTPUT_DIR / "phase3-baseline.json",
)


def main() -> int:
    metadata_path = DATASET_DIR / "dataset_metadata.json"
    frame_path = DATASET_DIR / "variant_c_full_context.parquet"
    if not metadata_path.is_file() or not frame_path.is_file():
        print("Cross-competition dataset is missing.")
        return 2
    before = {path: path.read_bytes() if path.is_file() else None for path in PRESERVED}
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    frame = pd.read_parquet(frame_path)
    today = datetime.now(timezone.utc).date()
    development = frame.loc[development_mask(frame, today)].copy()
    seasons = _season_order(development)
    if len(seasons) < 3:
        print("Not enough development seasons for a context validation fold.")
        return 1
    validation_season = seasons[-1]
    train = development.loc[development["season_name"].astype(str).isin(seasons[:-1])]
    validation = development.loc[development["season_name"].astype(str) == validation_season]
    rows = _predict(train, validation, metadata)
    ledger_path = OUTPUT_DIR / "predictions" / "match_predictions.parquet"
    write_prediction_ledger(pd.DataFrame(rows), ledger_path)
    readiness = {
        "status": "cup_history_imported",
        "reason": (
            "The cross-competition dataset contains cup matches. "
            "An older readiness file that said cup history was not imported is no longer current."
        ),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "dataset_fingerprint": metadata.get("fingerprint"),
        "feature_schema_version": metadata.get("league_feature_schema_version") or FEATURE_SCHEMA_VERSION,
        "dataset_version": metadata.get("league_dataset_version") or DATASET_VERSION,
        "context_cup_matches": metadata.get("context_cup_matches"),
        "phase3_artifacts_preserved": True,
        "predictive_improvement_claimed": False,
        "per_match_predictions": "predictions/match_predictions.parquet",
        "development_validation_season": validation_season,
        "exposed_evaluation_seasons_excluded": ["2024/2025", "2025/2026"],
    }
    (OUTPUT_DIR / "readiness.json").write_text(json.dumps(readiness, indent=2) + "\n", encoding="utf-8")
    for path, content in before.items():
        if content is None:
            continue
        if path.read_bytes() != content:
            path.write_bytes(content)
            print(f"Restored preserved artifact {path}")
    print(json.dumps({"rows": len(rows), "ledger": str(ledger_path), "validation_season": validation_season}, indent=2))
    return 0


def _predict(train: pd.DataFrame, validation: pd.DataFrame, metadata: dict[str, object]) -> list[dict[str, object]]:
    dataset_version = str(metadata.get("league_dataset_version") or DATASET_VERSION)
    logistic_features = ["elo_difference", "rest_days_difference_all_comp", "matches_last_7_difference_all_comp"]
    poisson_features = ["rest_days_difference_all_comp", "home_matches_last_7_all_comp", "away_matches_last_7_all_comp"]
    specs = (
        ("context_logistic", ContextLogisticModel(logistic_features), logistic_features),
        ("context_poisson", ContextPoissonModel(poisson_features), poisson_features),
        ("context_dixon_coles", ContextDixonColesModel(poisson_features), poisson_features),
    )
    rows: list[dict[str, object]] = []
    for _name, model, features in specs:
        fitted_on = train.dropna(subset=features)
        scored = validation.dropna(subset=features)
        model.fit(fitted_on)
        for item, source in zip(model.predict(scored), scored.itertuples(index=False), strict=True):
            rows.append(
                {
                    "match_id": item.match_id,
                    "model_name": item.model,
                    "model_version": item.model_version,
                    "dataset_version": dataset_version,
                    "prediction_cutoff": pd.Timestamp(source.prediction_cutoff).isoformat(),
                    "evaluation_fold": f"development:{source.season_name}",
                    "evaluation_run": "development_validation",
                    "actual_result": str(source.match_result),
                    "home_win_probability": item.probabilities.home_win,
                    "draw_probability": item.probabilities.draw,
                    "away_win_probability": item.probabilities.away_win,
                }
            )
    return rows


def _season_order(frame: pd.DataFrame) -> list[str]:
    ordered = frame.sort_values(["kickoff_time", "match_id"], kind="mergesort")
    names: list[str] = []
    for name in ordered["season_name"].astype(str):
        if name not in names:
            names.append(name)
    return names


if __name__ == "__main__":
    raise SystemExit(main())
