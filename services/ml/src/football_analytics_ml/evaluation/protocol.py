"""Phase 4 development protocol.

2024/2025 and 2025/2026 were already used while the statistical models were
developed. They stay available for retrospective reports. They are not an
untouched final test. The ongoing season is prospective: its results are not
training labels, and a prediction for a future fixture is logged before kickoff.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime

import pandas as pd

from football_analytics_ml.dataset.splits import infer_ongoing_season_names

EXPOSED_EVALUATION_SEASONS: tuple[str, ...] = ("2024/2025", "2025/2026")
HISTORICAL_TRAINING_SEASONS: tuple[str, ...] = (
    "2016/2017",
    "2017/2018",
    "2018/2019",
    "2019/2020",
    "2020/2021",
    "2021/2022",
    "2022/2023",
)
DEVELOPMENT_VALIDATION_SEASONS: tuple[str, ...] = ("2023/2024",)
PREDICTION_LOG_FIELDS: tuple[str, ...] = (
    "match_id",
    "model_name",
    "model_version",
    "dataset_version",
    "prediction_cutoff",
    "logged_at",
    "kickoff_time",
    "home_win_probability",
    "draw_probability",
    "away_win_probability",
)


@dataclass(frozen=True)
class Phase4Protocol:
    historical_training_seasons: tuple[str, ...]
    development_validation_seasons: tuple[str, ...]
    exposed_evaluation_seasons: tuple[str, ...]
    prospective_note: str

    def as_dict(self) -> dict[str, object]:
        return {
            "historical_training_seasons": list(self.historical_training_seasons),
            "development_validation_seasons": list(self.development_validation_seasons),
            "exposed_evaluation_seasons": list(self.exposed_evaluation_seasons),
            "exposed_evaluation_status": "previously_published",
            "prospective_evaluation": self.prospective_note,
            "prediction_log_fields": list(PREDICTION_LOG_FIELDS),
            "selection_rule": (
                "Parameters are chosen on development validation and walk-forward "
                "windows inside the historical seasons. Exposed seasons are reported "
                "and are not used to choose a new model."
            ),
        }


def phase4_protocol() -> Phase4Protocol:
    return Phase4Protocol(
        historical_training_seasons=HISTORICAL_TRAINING_SEASONS,
        development_validation_seasons=DEVELOPMENT_VALIDATION_SEASONS,
        exposed_evaluation_seasons=EXPOSED_EVALUATION_SEASONS,
        prospective_note=(
            "Log the probability vector before kickoff. Attach the observed result "
            "only after the match is finished and its assumed availability instant "
            "has passed. The ongoing season is not a training label."
        ),
    )


def claims_pristine_holdout(test_seasons: list[str] | tuple[str, ...], *, marked_pristine: bool) -> bool:
    """True when an already published season is also marked as an untouched holdout."""
    exposed = set(EXPOSED_EVALUATION_SEASONS)
    return marked_pristine and any(season in exposed for season in test_seasons)


def development_mask(frame: pd.DataFrame, today: date | datetime, *, season_column: str = "season_name") -> pd.Series:
    """Rows that may be used to develop a Phase 4 model.

    Exposed evaluation seasons and the ongoing season are excluded.
    """
    seasons = frame[season_column].astype(str)
    ongoing = set(infer_ongoing_season_names(seasons.unique(), today))
    blocked = set(EXPOSED_EVALUATION_SEASONS) | ongoing
    return ~seasons.isin(blocked)


def assess_dataset_protocol(
    season_names: list[str] | tuple[str, ...],
    *,
    train_seasons: list[str] | tuple[str, ...],
    test_seasons: list[str] | tuple[str, ...],
    today: date | datetime,
) -> dict[str, object]:
    """Describe how the stored split relates to the Phase 4 protocol."""
    present = set(season_names)
    ongoing = infer_ongoing_season_names(sorted(present), today)
    ongoing_in_training = sorted(set(ongoing) & set(train_seasons))
    exposed_in_test = sorted(set(EXPOSED_EVALUATION_SEASONS) & set(test_seasons))
    return {
        "protocol": phase4_protocol().as_dict(),
        "seasons_present": sorted(present),
        "ongoing_seasons": ongoing,
        "ongoing_in_training": ongoing_in_training,
        "exposed_seasons_in_test": exposed_in_test,
        "exposed_seasons_called_pristine": claims_pristine_holdout(test_seasons, marked_pristine=False),
        "prospective_fixtures": (
            "Future fixtures, including the ongoing season once it is imported, "
            "are scored only from predictions logged before kickoff."
        ),
    }
