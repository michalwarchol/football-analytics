"""Walk-forward ablation of cross-competition feature groups.

Hyperparameters stay fixed. The final Phase 3 test seasons are not a tuning
target. Match-level log loss is resampled by season because matches in the
same season are not independent.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.models.base import InsufficientDataError, MatchPrediction
from football_analytics_ml.models.context_logistic import ContextLogisticModel

ABLATION_GROUPS: dict[str, list[str]] = {
    "league_only": ["elo_difference"],
    "rest_days": ["elo_difference", "rest_days_difference_all_comp"],
    "rest_and_congestion": [
        "elo_difference",
        "rest_days_difference_all_comp",
        "matches_last_7_difference_all_comp",
        "matches_last_14_difference_all_comp",
        "short_rest_difference_all_comp",
    ],
    "all_schedule": [
        "elo_difference",
        "rest_days_difference_all_comp",
        "matches_last_7_difference_all_comp",
        "matches_last_14_difference_all_comp",
        "home_matches_last_7_all_comp",
        "away_matches_last_7_all_comp",
        "home_cup_matches_last_14",
        "away_cup_matches_last_14",
        "home_european_matches_last_14",
        "away_european_matches_last_14",
        "short_rest_difference_all_comp",
    ],
    "schedule_and_cup_performance": [
        "elo_difference",
        "rest_days_difference_all_comp",
        "matches_last_7_difference_all_comp",
        "home_goals_last_5_all_comp",
        "away_goals_last_5_all_comp",
        "home_form_last_5_all_comp",
        "away_form_last_5_all_comp",
        "home_recent_cup_win_rate",
        "away_recent_cup_win_rate",
    ],
    "full_context": [
        "elo_difference",
        "rest_days_difference_all_comp",
        "matches_last_7_difference_all_comp",
        "home_goals_last_5_all_comp",
        "away_goals_last_5_all_comp",
        "home_form_last_5_all_comp",
        "away_form_last_5_all_comp",
        "elo_difference_all_comp",
        "home_elo_all_comp_is_prior",
        "away_elo_all_comp_is_prior",
    ],
}


def run_ablation(
    frame: pd.DataFrame,
    *,
    min_train_seasons: int = 2,
    regularization_c: float = 1.0,
    random_seed: int = 42,
    groups: dict[str, list[str]] | None = None,
) -> dict[str, Any]:
    selected = groups or ABLATION_GROUPS
    seasons = sorted(frame["season_name"].astype(str).unique())
    pooled: dict[str, list[MatchPrediction]] = {name: [] for name in selected}
    pooled_results: dict[str, list[str]] = {name: [] for name in selected}
    folds: list[dict[str, Any]] = []
    for index, season in enumerate(seasons):
        if index < min_train_seasons:
            continue
        train = frame[frame["season_name"].astype(str).isin(seasons[:index])].copy()
        test = frame[frame["season_name"].astype(str) == season].copy()
        if train.empty or test.empty:
            continue
        fold: dict[str, Any] = {"test_season": season, "train_seasons": seasons[:index], "groups": {}}
        for name, features in selected.items():
            model = ContextLogisticModel(features, regularization_c=regularization_c, random_seed=random_seed)
            complete_train = train.dropna(subset=features)
            try:
                model.fit(complete_train)
            except InsufficientDataError as error:
                fold["groups"][name] = {"matches": 0, "error": str(error)}
                continue
            complete = test.dropna(subset=features)
            if complete.empty:
                fold["groups"][name] = {"matches": 0}
                continue
            predictions = model.predict(complete)
            pooled[name].extend(predictions)
            pooled_results[name].extend(complete["match_result"].astype(str).tolist())
            loss = multiclass_log_loss(predictions, complete["match_result"])
            brier = multiclass_brier_score(predictions, complete["match_result"])
            fold["groups"][name] = {
                "matches": int(len(complete)),
                "log_loss": loss["log_loss"],
                "brier_score": brier,
            }
        folds.append(fold)

    common_ids = set.intersection(*(
        {item.match_id for item in predictions} for predictions in pooled.values() if predictions
    )) if all(pooled.values()) else set()
    summary = []
    for name, predictions in pooled.items():
        if not predictions:
            summary.append({"group": name, "matches": 0, "log_loss": None, "brier_score": None})
            continue
        results = pd.Series(pooled_results[name])
        loss = multiclass_log_loss(predictions, results)
        brier = multiclass_brier_score(predictions, results)
        summary.append(
            {
                "group": name,
                "matches": int(len(predictions)),
                "log_loss": loss["log_loss"],
                "brier_score": brier,
                "common_matches": len(common_ids),
            }
        )
    paired = _paired_differences(pooled, pooled_results, frame, common_ids, random_seed)
    return {
        "protocol": "walk_forward_by_season",
        "hyperparameters_searched": False,
        "regularization_c": regularization_c,
        "test_rows_used_for_tuning": False,
        "groups": summary,
        "folds": folds,
        "paired_differences_versus_league_only": paired,
        "note": "A lower log loss is better. The largest model is not selected unless the walk-forward loss improves.",
    }


def _paired_differences(
    pooled: dict[str, list[MatchPrediction]],
    pooled_results: dict[str, list[str]],
    frame: pd.DataFrame,
    common_ids: set[str],
    random_seed: int,
) -> list[dict[str, Any]]:
    if "league_only" not in pooled or not common_ids:
        return []
    baseline = {item.match_id: item for item in pooled["league_only"] if item.match_id in common_ids}
    season_by_match = dict(zip(frame["match_id"].astype(str), frame["season_name"].astype(str), strict=False))
    rows = []
    for name, predictions in pooled.items():
        if name == "league_only":
            continue
        current = {item.match_id: item for item in predictions if item.match_id in common_ids}
        ids = sorted(set(baseline) & set(current))
        if not ids:
            continue
        base_predictions = [baseline[match_id] for match_id in ids]
        other_predictions = [current[match_id] for match_id in ids]
        labels = pd.Series([_label_for(pooled_results["league_only"], pooled["league_only"], match_id) for match_id in ids])
        base_loss = _per_match_log_loss(base_predictions, labels)
        other_loss = _per_match_log_loss(other_predictions, labels)
        seasons = [season_by_match[match_id] for match_id in ids]
        difference = float(np.mean(other_loss - base_loss))
        interval = _season_block_interval(other_loss - base_loss, seasons, random_seed)
        rows.append(
            {
                "group": name,
                "compared_with": "league_only",
                "matches": len(ids),
                "mean_log_loss_difference": difference,
                "season_block_interval_95": interval,
                "negative_difference_favors_this_group": True,
            }
        )
    return rows


def _label_for(labels: list[str], predictions: list[MatchPrediction], match_id: str) -> str:
    for label, prediction in zip(labels, predictions, strict=True):
        if prediction.match_id == match_id:
            return label
    raise KeyError(match_id)


def _per_match_log_loss(predictions: list[MatchPrediction], labels: pd.Series) -> np.ndarray:
    index = {"H": 0, "D": 1, "A": 2}
    losses = []
    for prediction, label in zip(predictions, labels.astype(str), strict=True):
        probability = prediction.probabilities.as_array()[index[label]]
        losses.append(-np.log(max(min(probability, 1.0), 1e-15)))
    return np.asarray(losses, dtype=float)


def _season_block_interval(differences: np.ndarray, seasons: list[str], random_seed: int) -> dict[str, float] | None:
    unique = sorted(set(seasons))
    if len(unique) < 2:
        return None
    grouped = {season: differences[np.asarray(seasons) == season] for season in unique}
    rng = np.random.default_rng(random_seed)
    samples = []
    for _ in range(200):
        drawn = rng.choice(unique, size=len(unique), replace=True)
        values = np.concatenate([grouped[season] for season in drawn])
        samples.append(float(np.mean(values)))
    return {"low": float(np.quantile(samples, 0.025)), "high": float(np.quantile(samples, 0.975))}
