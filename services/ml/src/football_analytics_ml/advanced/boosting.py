"""Multiclass XGBoost and LightGBM models.

Probabilities are uncalibrated unless a caller labels a later transformation.
Training uses the CPU histogram method.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import lightgbm as lgb
import numpy as np
import pandas as pd
import xgboost as xgb

from football_analytics_ml.advanced.preprocessing import Preprocessor
from football_analytics_ml.advanced.probabilities import CLASS_ORDER, encode_results, validate_probability_matrix
from football_analytics_ml.models.base import InsufficientDataError

PROBABILITY_LABEL_UNCALIBRATED = "uncalibrated"


@dataclass
class FittedBooster:
    algorithm: str
    booster: Any
    preprocessor: Preprocessor
    parameters: dict[str, Any]
    trees: int
    probability_label: str = PROBABILITY_LABEL_UNCALIBRATED

    def predict_proba(self, frame: pd.DataFrame) -> np.ndarray:
        matrix = self.preprocessor.transform(frame)
        return self.predict_proba_matrix(matrix)

    def predict_proba_matrix(self, matrix: pd.DataFrame) -> np.ndarray:
        if list(matrix.columns) != self.preprocessor.output_columns_:
            raise ValueError("feature matrix column order does not match the fitted preprocessor")
        if self.algorithm == "xgboost":
            raw = self.booster.predict(xgb.DMatrix(matrix, feature_names=list(matrix.columns)))
        elif self.algorithm == "lightgbm":
            raw = self.booster.predict(matrix)
        else:
            raise ValueError(f"unknown algorithm {self.algorithm}")
        return validate_probability_matrix(np.asarray(raw, dtype=float))


def fit_booster(
    algorithm: str,
    frame: pd.DataFrame,
    candidates: list[str],
    parameters: dict[str, Any],
    *,
    seed: int,
    n_jobs: int,
    early_stopping_frame: pd.DataFrame | None = None,
    early_stopping_rounds: int = 25,
    missing_indicator_min_rate: float = 0.01,
    missing_indicator_max_rate: float = 0.99,
    strict_registry: bool = True,
    trees: int | None = None,
) -> FittedBooster:
    if frame.empty:
        raise InsufficientDataError(f"{algorithm} received no training rows")
    labels = encode_results(frame["match_result"])
    if len(set(labels.tolist())) < 3:
        raise InsufficientDataError(f"{algorithm} training rows do not contain H, D, and A")
    preprocessor = Preprocessor(
        missing_indicator_min_rate=missing_indicator_min_rate,
        missing_indicator_max_rate=missing_indicator_max_rate,
        strict_registry=strict_registry,
    )
    preprocessor.fit(frame, candidates)
    matrix = preprocessor.transform(frame)
    eval_matrix = None
    eval_labels = None
    if early_stopping_frame is not None:
        if early_stopping_frame.empty:
            raise InsufficientDataError("early-stopping frame is empty")
        eval_labels = encode_results(early_stopping_frame["match_result"])
        eval_matrix = preprocessor.transform(early_stopping_frame)
    chosen_trees = int(parameters["n_estimators"] if trees is None else trees)
    if algorithm == "xgboost":
        booster, used = _fit_xgboost(
            matrix,
            labels,
            parameters,
            seed=seed,
            n_jobs=n_jobs,
            trees=chosen_trees,
            eval_matrix=eval_matrix,
            eval_labels=eval_labels,
            early_stopping_rounds=early_stopping_rounds,
        )
    elif algorithm == "lightgbm":
        booster, used = _fit_lightgbm(
            matrix,
            labels,
            parameters,
            seed=seed,
            n_jobs=n_jobs,
            trees=chosen_trees,
            eval_matrix=eval_matrix,
            eval_labels=eval_labels,
            early_stopping_rounds=early_stopping_rounds,
        )
    else:
        raise ValueError(f"unknown algorithm {algorithm}")
    stored = dict(parameters)
    stored["n_estimators"] = used
    stored["n_estimators_cap"] = int(parameters["n_estimators"])
    return FittedBooster(algorithm, booster, preprocessor, stored, used)


def _fit_xgboost(
    matrix: pd.DataFrame,
    labels: np.ndarray,
    parameters: dict[str, Any],
    *,
    seed: int,
    n_jobs: int,
    trees: int,
    eval_matrix: pd.DataFrame | None,
    eval_labels: np.ndarray | None,
    early_stopping_rounds: int,
) -> tuple[Any, int]:
    params = {
        "objective": "multi:softprob",
        "num_class": 3,
        "max_depth": int(parameters["max_depth"]),
        "eta": float(parameters["learning_rate"]),
        "min_child_weight": float(parameters["min_child_weight"]),
        "subsample": float(parameters["subsample"]),
        "colsample_bytree": float(parameters["colsample_bytree"]),
        "reg_lambda": float(parameters["reg_lambda"]),
        "reg_alpha": float(parameters["reg_alpha"]),
        "tree_method": "hist",
        "device": "cpu",
        "seed": seed,
        "eval_metric": "mlogloss",
        "verbosity": 0,
        "nthread": n_jobs,
    }
    train = xgb.DMatrix(matrix, label=labels, feature_names=list(matrix.columns))
    evals = None
    rounds = None
    if eval_matrix is not None and eval_labels is not None:
        valid = xgb.DMatrix(eval_matrix, label=eval_labels, feature_names=list(matrix.columns))
        evals = [(valid, "validation")]
        rounds = early_stopping_rounds
    booster = xgb.train(
        params,
        train,
        num_boost_round=trees,
        evals=evals,
        early_stopping_rounds=rounds,
        verbose_eval=False,
    )
    if rounds is None:
        used = trees
    else:
        used = int(booster.best_iteration) + 1
    return booster, used


def _fit_lightgbm(
    matrix: pd.DataFrame,
    labels: np.ndarray,
    parameters: dict[str, Any],
    *,
    seed: int,
    n_jobs: int,
    trees: int,
    eval_matrix: pd.DataFrame | None,
    eval_labels: np.ndarray | None,
    early_stopping_rounds: int,
) -> tuple[Any, int]:
    params = {
        "objective": "multiclass",
        "num_class": 3,
        "learning_rate": float(parameters["learning_rate"]),
        "num_leaves": int(parameters["num_leaves"]),
        "max_depth": int(parameters["max_depth"]),
        "min_child_samples": int(parameters["min_child_samples"]),
        "bagging_fraction": float(parameters["subsample"]),
        "bagging_freq": 1,
        "feature_fraction": float(parameters["colsample_bytree"]),
        "lambda_l2": float(parameters["reg_lambda"]),
        "lambda_l1": float(parameters["reg_alpha"]),
        "seed": seed,
        "bagging_seed": seed,
        "feature_fraction_seed": seed,
        "deterministic": True,
        "force_row_wise": True,
        "verbosity": -1,
        "num_threads": n_jobs,
        "device_type": "cpu",
        "metric": "multi_logloss",
    }
    train = lgb.Dataset(matrix, label=labels, feature_name=list(matrix.columns), free_raw_data=False)
    callbacks = None
    valid_sets = None
    valid_names = None
    if eval_matrix is not None and eval_labels is not None:
        valid = lgb.Dataset(
            eval_matrix,
            label=eval_labels,
            feature_name=list(matrix.columns),
            reference=train,
            free_raw_data=False,
        )
        valid_sets = [valid]
        valid_names = ["validation"]
        callbacks = [lgb.early_stopping(early_stopping_rounds, verbose=False), lgb.log_evaluation(period=0)]
    booster = lgb.train(
        params,
        train,
        num_boost_round=trees,
        valid_sets=valid_sets,
        valid_names=valid_names,
        callbacks=callbacks,
    )
    if callbacks is None or not booster.best_iteration:
        used = trees
    else:
        used = int(booster.best_iteration)
    return booster, used


def builtin_importance(model: FittedBooster) -> list[dict[str, float | str]]:
    names = model.preprocessor.output_columns_
    if model.algorithm == "xgboost":
        gain = model.booster.get_score(importance_type="gain")
        weight = model.booster.get_score(importance_type="weight")
        rows = [
            {"feature": name, "gain": float(gain.get(name, 0.0)), "split_count": float(weight.get(name, 0.0))}
            for name in names
        ]
    else:
        gain = model.booster.feature_importance(importance_type="gain")
        weight = model.booster.feature_importance(importance_type="split")
        rows = [
            {"feature": name, "gain": float(gain_value), "split_count": float(split_value)}
            for name, gain_value, split_value in zip(names, gain, weight, strict=True)
        ]
    rows.sort(key=lambda item: (-float(item["gain"]), str(item["feature"])))
    return rows


def class_order() -> tuple[str, ...]:
    return CLASS_ORDER
