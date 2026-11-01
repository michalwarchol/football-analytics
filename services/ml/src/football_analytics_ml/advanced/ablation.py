"""Feature-group ablation with hyperparameters frozen on variant A."""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.advanced.boosting import fit_booster
from football_analytics_ml.advanced.config import AdvancedConfig
from football_analytics_ml.advanced.datasets import ablation_column_sets
from football_analytics_ml.advanced.protocol import assert_development_seasons
from football_analytics_ml.advanced.scoring import per_match_log_loss
from football_analytics_ml.advanced.uncertainty import grouped_mean_interval
from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.models.base import MatchPrediction, OutcomeProbabilities


def run_feature_ablation(
    frame: pd.DataFrame,
    train: pd.DataFrame,
    validation: pd.DataFrame,
    frozen_by_algorithm: dict[str, dict[str, Any]],
    config: AdvancedConfig,
) -> dict[str, Any]:
    """Score feature groups on the development fixtures.

    ``frozen_by_algorithm`` holds the variant A parameters and tree count.
    Those values are not retuned on the richer groups or on the exposed seasons.
    """
    assert_development_seasons(config.validation_seasons, purpose="feature ablation")
    groups = ablation_column_sets(frame)
    algorithms: dict[str, list[dict[str, Any]]] = {}
    for algorithm, frozen in frozen_by_algorithm.items():
        scored: list[dict[str, Any]] = []
        losses: dict[str, np.ndarray] = {}
        for name, columns in groups.items():
            model = fit_booster(
                algorithm,
                train,
                columns,
                frozen["parameters"],
                seed=config.random_seed,
                n_jobs=config.n_jobs,
                trees=int(frozen["trees"]),
                missing_indicator_min_rate=config.missing_indicator_min_rate,
                missing_indicator_max_rate=config.missing_indicator_max_rate,
            )
            probabilities = model.predict_proba(validation)
            predictions = [
                MatchPrediction(
                    match_id=str(match_id),
                    model=algorithm,
                    model_version="ablation",
                    probabilities=OutcomeProbabilities(float(row[0]), float(row[1]), float(row[2])),
                )
                for match_id, row in zip(validation["match_id"].astype(str), probabilities, strict=True)
            ]
            loss = multiclass_log_loss(predictions, validation["match_result"])
            brier = multiclass_brier_score(predictions, validation["match_result"])
            losses[name] = per_match_log_loss(probabilities, validation["match_result"])
            scored.append(
                {
                    "group": name,
                    "candidate_features": columns,
                    "features_after_preprocessing": model.preprocessor.output_columns_,
                    "dropped_columns": model.preprocessor.dropped_columns_,
                    "matches": int(len(validation)),
                    "log_loss": loss["log_loss"],
                    "brier_score": brier,
                    "trees": model.trees,
                }
            )
        reference = losses["league_only"]
        months = pd.to_datetime(validation["kickoff_time"], utc=True).dt.strftime("%Y-%m")
        for item in scored:
            difference = losses[item["group"]] - reference
            item["log_loss_minus_league_only"] = float(difference.mean())
            item["improves_validation_log_loss"] = bool(item["log_loss_minus_league_only"] < 0)
            item["month_block_interval"] = grouped_mean_interval(
                difference,
                months,
                resamples=config.bootstrap_resamples,
                seed=config.random_seed,
            )
        algorithms[algorithm] = scored
    return {
        "protocol": "development_validation_only",
        "hyperparameters": "frozen from the variant A search for each algorithm",
        "hyperparameters_retuned_on_groups": False,
        "exposed_seasons_used": False,
        "validation_seasons": list(config.validation_seasons),
        "interpretation": (
            "A negative log-loss difference means the group scored lower than league-only "
            "features under the same hyperparameters. The month-block interval is a "
            "resampling range, not proof of a causal cup effect. The most complex group "
            "is not selected automatically."
        ),
        "algorithms": algorithms,
    }
