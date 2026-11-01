"""Draw-aware Elo probabilities.

Pre-match ``elo_difference`` is mapped to home/draw/away probabilities with
L2-regularized multinomial logistic regression. The intercept is the
home-advantage baseline at an equal rating. The three probabilities are one
softmax, not two binary models subtracted from each other.

When the configured Elo K-factor and home advantage match the dataset, the
stored ``elo_difference`` column is used. Tuning either rating parameter
replays Elo from the match results with ``EloEngine`` so the features belong
to that configuration. Replay still applies a result only after its assumed
availability instant.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression

from football_analytics_ml.features.elo import EloEngine, EloMatch, EloTarget
from football_analytics_ml.models.base import (
    InsufficientDataError,
    MatchPrediction,
    MissingFeatureError,
    PredictionModel,
    require_columns,
    require_finite_column,
    validate_outcome_probabilities,
)

ELO_BASELINE_VERSION = "1.0.0"
_CLASS_ORDER = ("H", "D", "A")


class EloBaseline(PredictionModel):
    name = "elo_baseline"
    version = ELO_BASELINE_VERSION

    def __init__(
        self,
        *,
        regularization_c: float = 1.0,
        random_seed: int = 42,
        elo_k_factor: float | None = None,
        elo_home_advantage: float | None = None,
        elo_initial_rating: float = 1500.0,
        elo_offseason_regression: float = 0.0,
        result_availability_delay_hours: float = 3.0,
        dataset_elo_k_factor: float | None = None,
        dataset_elo_home_advantage: float | None = None,
    ) -> None:
        if regularization_c <= 0:
            raise ValueError("regularization_c must be positive")
        self.regularization_c = float(regularization_c)
        self.random_seed = int(random_seed)
        self.elo_k_factor = None if elo_k_factor is None else float(elo_k_factor)
        self.elo_home_advantage = None if elo_home_advantage is None else float(elo_home_advantage)
        self.elo_initial_rating = float(elo_initial_rating)
        self.elo_offseason_regression = float(elo_offseason_regression)
        self.result_availability_delay_hours = float(result_availability_delay_hours)
        self.dataset_elo_k_factor = None if dataset_elo_k_factor is None else float(dataset_elo_k_factor)
        self.dataset_elo_home_advantage = (
            None if dataset_elo_home_advantage is None else float(dataset_elo_home_advantage)
        )
        self._intercept: np.ndarray | None = None
        self._coefficient: np.ndarray | None = None
        self._training_matches = 0
        self._feature_source = "dataset_column"

    def fit(self, frame: pd.DataFrame, *, feature_frame: pd.DataFrame | None = None) -> None:
        require_columns(frame, ("match_id", "match_result"))
        if frame.empty:
            raise InsufficientDataError("elo baseline received no matches")
        labels = frame["match_result"].astype(str)
        if set(labels) != set(_CLASS_ORDER):
            raise InsufficientDataError("elo baseline requires at least one home win, draw, and away win")
        features = self._feature_values(frame, feature_frame, fitting=True).to_numpy(dtype=float)
        classifier = LogisticRegression(
            C=self.regularization_c,
            solver="lbfgs",
            max_iter=1000,
            random_state=self.random_seed,
        )
        classifier.fit(features.reshape(-1, 1), labels.to_numpy())
        class_index = [list(classifier.classes_).index(label) for label in _CLASS_ORDER]
        self._intercept = np.asarray(classifier.intercept_, dtype=float)[class_index]
        self._coefficient = np.asarray(classifier.coef_, dtype=float)[class_index, 0]
        self._training_matches = int(len(frame))

    def predict(
        self,
        frame: pd.DataFrame,
        *,
        feature_frame: pd.DataFrame | None = None,
        history: pd.DataFrame | None = None,
    ) -> list[MatchPrediction]:
        self.ensure_fitted()
        require_columns(frame, ("match_id",))
        features = self._feature_values(
            frame,
            feature_frame if feature_frame is not None else history,
            fitting=False,
        ).to_numpy()
        if self._intercept is None or self._coefficient is None:
            raise InsufficientDataError("elo baseline has not been fitted")
        cutoffs = frame["prediction_cutoff"] if "prediction_cutoff" in frame.columns else [None] * len(frame)
        competitions = frame["competition_id"] if "competition_id" in frame.columns else [None] * len(frame)
        predictions: list[MatchPrediction] = []
        for match_id, elo_difference, cutoff, competition_id in zip(
            frame["match_id"].astype(str),
            features,
            cutoffs,
            competitions,
            strict=True,
        ):
            probabilities = _softmax(self._intercept + self._coefficient * float(elo_difference))
            parsed_cutoff = None if cutoff is None or pd.isna(cutoff) else pd.Timestamp(cutoff).to_pydatetime()
            predictions.append(
                MatchPrediction(
                    match_id=match_id,
                    model=self.name,
                    model_version=self.version,
                    probabilities=validate_outcome_probabilities(*probabilities),
                    prediction_cutoff=parsed_cutoff,
                    competition_id=None if competition_id is None else str(competition_id),
                )
            )
        return predictions

    def parameters(self) -> dict[str, Any]:
        if self._intercept is None or self._coefficient is None:
            return {}
        return {
            "regularization_c": self.regularization_c,
            "random_seed": self.random_seed,
            "classes": list(_CLASS_ORDER),
            "intercept": [float(value) for value in self._intercept],
            "coefficient": [float(value) for value in self._coefficient],
            "feature": "elo_difference",
            "feature_source": self._feature_source,
            "elo_k_factor": self.elo_k_factor,
            "elo_home_advantage": self.elo_home_advantage,
            "elo_initial_rating": self.elo_initial_rating,
            "elo_offseason_regression": self.elo_offseason_regression,
            "result_availability_delay_hours": self.result_availability_delay_hours,
            "training_matches": self._training_matches,
        }

    def metadata(self) -> dict[str, Any]:
        return {
            "model": self.name,
            "model_version": self.version,
            "description": "Multinomial logistic map from pre-match Elo difference to three-way probabilities.",
            "home_advantage": "logistic intercept at elo_difference = 0",
            "uses_target_match_result": False,
        }

    @classmethod
    def from_parameters(cls, parameters: dict[str, Any]) -> EloBaseline:
        model = cls(
            regularization_c=float(parameters["regularization_c"]),
            random_seed=int(parameters["random_seed"]),
            elo_k_factor=parameters.get("elo_k_factor"),
            elo_home_advantage=parameters.get("elo_home_advantage"),
            elo_initial_rating=float(parameters.get("elo_initial_rating", 1500.0)),
            elo_offseason_regression=float(parameters.get("elo_offseason_regression", 0.0)),
            result_availability_delay_hours=float(parameters.get("result_availability_delay_hours", 3.0)),
        )
        model._intercept = np.asarray(parameters["intercept"], dtype=float)
        model._coefficient = np.asarray(parameters["coefficient"], dtype=float)
        model._feature_source = str(parameters["feature_source"])
        model._training_matches = int(parameters["training_matches"])
        return model

    def _uses_replay(self) -> bool:
        if self._intercept is not None and self._feature_source == "dataset_column":
            return False
        if self.elo_k_factor is None or self.elo_home_advantage is None:
            return False
        if self.dataset_elo_k_factor is None or self.dataset_elo_home_advantage is None:
            return True
        return (
            self.elo_k_factor != self.dataset_elo_k_factor
            or self.elo_home_advantage != self.dataset_elo_home_advantage
        )

    def _feature_values(
        self,
        frame: pd.DataFrame,
        feature_frame: pd.DataFrame | None,
        *,
        fitting: bool,
    ) -> pd.Series:
        if self._uses_replay():
            source = frame if feature_frame is None and fitting else feature_frame
            if source is None:
                raise MissingFeatureError(
                    "Elo replay needs the historical matches that were available at each cutoff. "
                    "Pass them as history. The stored Elo column is not reused once K or home advantage changes."
                )
            replayed = replay_elo_difference(
                source,
                targets=frame,
                k_factor=float(self.elo_k_factor),
                home_advantage=float(self.elo_home_advantage),
                initial_rating=self.elo_initial_rating,
                offseason_regression=self.elo_offseason_regression,
                result_availability_delay_hours=self.result_availability_delay_hours,
            )
            self._feature_source = "elo_replay"
            aligned = frame["match_id"].astype(str).map(replayed)
            if aligned.isna().any():
                raise MissingFeatureError("Elo replay did not produce a rating for every target match")
            return aligned.astype(float)
        self._feature_source = "dataset_column"
        return require_finite_column(frame, "elo_difference")


def replay_elo_difference(
    results: pd.DataFrame,
    *,
    targets: pd.DataFrame,
    k_factor: float,
    home_advantage: float,
    initial_rating: float,
    offseason_regression: float,
    result_availability_delay_hours: float,
) -> dict[str, float]:
    """Pre-match Elo difference for ``targets`` using ``results`` as history.

    A result updates ratings only when its assumed availability is strictly
    before the target cutoff. Passing later matches does not change earlier
    ratings. Null Elo values are not invented: every target receives the
    engine's initial rating until a prior result exists.
    """
    required = ("match_id", "season_id", "kickoff_time", "prediction_cutoff", "home_team_id", "away_team_id", "home_goals", "away_goals")
    require_columns(results, required)
    require_columns(targets, ("match_id", "season_id", "prediction_cutoff", "home_team_id", "away_team_id"))
    if bool(results[["home_goals", "away_goals"]].isna().to_numpy().any()):
        raise MissingFeatureError("Elo replay requires goal totals and does not replace nulls with zero")
    engine = EloEngine(
        initial_rating=initial_rating,
        k_factor=k_factor,
        home_advantage=home_advantage,
        offseason_regression=offseason_regression,
    )
    history = [
        EloMatch(
            match_id=str(row.match_id),
            season_id=str(row.season_id),
            result_available_at=(pd.Timestamp(row.kickoff_time) + pd.Timedelta(hours=result_availability_delay_hours)).to_pydatetime(),
            home_team_id=str(row.home_team_id),
            away_team_id=str(row.away_team_id),
            home_goals=int(row.home_goals),
            away_goals=int(row.away_goals),
        )
        for row in results.itertuples(index=False)
    ]
    target_rows = [
        EloTarget(
            match_id=str(row.match_id),
            season_id=str(row.season_id),
            cutoff=pd.Timestamp(row.prediction_cutoff).to_pydatetime(),
            home_team_id=str(row.home_team_id),
            away_team_id=str(row.away_team_id),
        )
        for row in targets.itertuples(index=False)
    ]
    ratings = engine.ratings_as_of(history, target_rows)
    return {match_id: rating.elo_difference for match_id, rating in ratings.items()}


def _softmax(logits: np.ndarray) -> tuple[float, float, float]:
    shifted = logits - np.max(logits)
    exp_values = np.exp(shifted)
    total = float(exp_values.sum())
    probs = exp_values / total
    return (float(probs[0]), float(probs[1]), float(probs[2]))
