"""Deterministic chronological grid search.

The development season and the exposed seasons are not arguments of this
search. Early stopping uses the last season of each training window, so the
fold score is not an independent estimate of that tree count.
"""

from __future__ import annotations

import time
from typing import Any

import numpy as np

from football_analytics_ml.advanced.boosting import fit_booster
from football_analytics_ml.advanced.config import AdvancedConfig
from football_analytics_ml.advanced.probabilities import validate_probability_matrix
from football_analytics_ml.advanced.protocol import SearchWindow, assert_development_seasons, search_windows
from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.models.base import MatchPrediction, OutcomeProbabilities

SELECTION_LIMITATION = (
    "Each search fold grows trees on all but the last season of its training window "
    "and chooses the tree count on that last season. The scored season is unseen. "
    "The fold log loss is therefore not an independent score of a tree count chosen "
    "on different matches. Development validation is not used for the grid or for "
    "early stopping. The final model is refit on the full historical window with "
    "the median selected tree count and no development early stopping."
)


def run_grid_search(
    frame: pd.DataFrame,
    candidates: list[str],
    algorithm: str,
    grid: tuple[dict[str, float | int], ...],
    config: AdvancedConfig,
    *,
    strict_registry: bool = True,
) -> dict[str, Any]:
    windows = search_windows(config.train_seasons, min_train_seasons=config.walk_forward_min_train_seasons)
    for window in windows:
        assert_development_seasons(
            [*window.fit_seasons, window.early_stopping_season, window.score_season],
            purpose="hyperparameter search",
        )
    started = time.perf_counter()
    trials: list[dict[str, Any]] = []
    for index, parameters in enumerate(grid):
        trial_started = time.perf_counter()
        folds: list[dict[str, Any]] = []
        error: str | None = None
        try:
            for window in windows:
                folds.append(
                    _score_window(
                        frame,
                        candidates,
                        algorithm,
                        parameters,
                        window,
                        config,
                        strict_registry=strict_registry,
                    )
                )
        except (ValueError, RuntimeError) as exc:
            error = str(exc)
        trial = {
            "trial": index,
            "algorithm": algorithm,
            "parameters": {key: _plain(value) for key, value in parameters.items()},
            "random_seed": config.random_seed,
            "folds": folds,
            "status": "failed" if error else "ok",
            "error": error,
            "runtime_seconds": time.perf_counter() - trial_started,
        }
        if folds and error is None:
            trial["mean_log_loss"] = float(sum(item["log_loss"] for item in folds) / len(folds))
            trial["mean_brier_score"] = float(sum(item["brier_score"] for item in folds) / len(folds))
            trial["median_trees"] = max(1, int(round(float(np.median([item["trees"] for item in folds])))))
        trials.append(trial)
    successful = [trial for trial in trials if trial["status"] == "ok"]
    if not successful:
        raise RuntimeError(f"{algorithm} hyperparameter search produced no successful trial")
    selected = min(successful, key=lambda trial: _selection_key(trial))
    return {
        "algorithm": algorithm,
        "limitation": SELECTION_LIMITATION,
        "development_validation_used": False,
        "exposed_seasons_used": False,
        "windows": [
            {
                "fit_seasons": list(window.fit_seasons),
                "early_stopping_season": window.early_stopping_season,
                "score_season": window.score_season,
            }
            for window in windows
        ],
        "trials": trials,
        "selected_trial": selected["trial"],
        "selected_parameters": selected["parameters"],
        "selected_trees": selected["median_trees"],
        "selected_mean_log_loss": selected["mean_log_loss"],
        "selected_mean_brier_score": selected["mean_brier_score"],
        "random_seed": config.random_seed,
        "runtime_seconds": time.perf_counter() - started,
    }


def _score_window(
    frame: pd.DataFrame,
    candidates: list[str],
    algorithm: str,
    parameters: dict[str, float | int],
    window: SearchWindow,
    config: AdvancedConfig,
    *,
    strict_registry: bool,
) -> dict[str, Any]:
    seasons = frame["season_name"].astype(str)
    fit_rows = frame.loc[seasons.isin(window.fit_seasons)]
    stopping_rows = frame.loc[seasons.eq(window.early_stopping_season)]
    score_rows = frame.loc[seasons.eq(window.score_season)]
    model = fit_booster(
        algorithm,
        fit_rows,
        candidates,
        parameters,
        seed=config.random_seed,
        n_jobs=config.n_jobs,
        early_stopping_frame=stopping_rows,
        early_stopping_rounds=config.early_stopping_rounds,
        missing_indicator_min_rate=config.missing_indicator_min_rate,
        missing_indicator_max_rate=config.missing_indicator_max_rate,
        strict_registry=strict_registry,
    )
    probabilities = validate_probability_matrix(model.predict_proba(score_rows))
    predictions = [
        MatchPrediction(
            match_id=str(match_id),
            model=algorithm,
            model_version="search",
            probabilities=OutcomeProbabilities(float(row[0]), float(row[1]), float(row[2])),
        )
        for match_id, row in zip(score_rows["match_id"].astype(str), probabilities, strict=True)
    ]
    loss = multiclass_log_loss(predictions, score_rows["match_result"])
    return {
        "score_season": window.score_season,
        "early_stopping_season": window.early_stopping_season,
        "fit_seasons": list(window.fit_seasons),
        "matches": int(len(score_rows)),
        "log_loss": loss["log_loss"],
        "brier_score": multiclass_brier_score(predictions, score_rows["match_result"]),
        "trees": model.trees,
    }


def _selection_key(trial: dict[str, Any]) -> tuple[float, float, int, int]:
    parameters = trial["parameters"]
    complexity = int(parameters.get("max_depth", parameters.get("num_leaves", 0)))
    return (
        float(trial["mean_log_loss"]),
        float(trial["mean_brier_score"]),
        complexity,
        int(parameters["n_estimators"]),
    )


def _plain(value: float | int) -> float | int:
    if isinstance(value, int) and not isinstance(value, bool):
        return int(value)
    return float(value)
