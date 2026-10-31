"""Checks for future training extracts.

Missing statistics stay missing. This module never fills them with zero.
"""

from dataclasses import dataclass

import pandas as pd

REQUIRED_COLUMNS = ("match_id", "kickoff_time", "home_team_id", "away_team_id")

# These describe a match after it is played. They must not be used as features
# for predicting that same match.
POST_MATCH_COLUMNS = frozenset(
    {
        "home_goals",
        "away_goals",
        "shots",
        "shots_on_target",
        "corners",
        "fouls",
        "yellow_cards",
        "red_cards",
        "xg",
        "xga",
    }
)


@dataclass(frozen=True)
class ValidationReport:
    valid: bool
    errors: list[str]


def validate_match_frame(frame: pd.DataFrame) -> ValidationReport:
    errors: list[str] = []
    missing = [column for column in REQUIRED_COLUMNS if column not in frame.columns]
    if missing:
        errors.append(f"missing columns: {', '.join(missing)}")
        return ValidationReport(valid=False, errors=errors)

    if frame["match_id"].duplicated().any():
        errors.append("duplicate match_id values")
    if (frame["home_team_id"] == frame["away_team_id"]).any():
        errors.append("a match lists the same home and away team")

    kickoff = pd.to_datetime(frame["kickoff_time"], utc=True, errors="coerce")
    if kickoff.isna().any():
        errors.append("kickoff_time contains values that are not timestamps")

    for column in ("home_goals", "away_goals"):
        if column not in frame.columns:
            continue
        numeric = pd.to_numeric(frame[column], errors="coerce")
        present = frame[column].notna()
        if (present & numeric.isna()).any() or (present & (numeric < 0)).any():
            errors.append(f"{column} contains invalid scores")

    return ValidationReport(valid=not errors, errors=errors)


def pre_match_feature_columns(columns: list[str]) -> list[str]:
    """Return columns that are unsafe to use as features of the same match."""
    return [column for column in columns if column in POST_MATCH_COLUMNS]


def rows_known_before_kickoff(
    frame: pd.DataFrame,
    *,
    as_of_column: str,
    kickoff_column: str,
    precision_column: str | None = None,
) -> pd.Series:
    """True only when the observation timestamp is strictly before kickoff.

    When ``precision_column`` is set, DATE_ONLY and CLOCK_WITHOUT_ZONE rows are
    false. Those timestamps are not verified UTC instants. Omitting the column
    does not prove the kickoff is verified; call ``rows_with_verified_kickoff``.
    """
    as_of = pd.to_datetime(frame[as_of_column], utc=True, errors="coerce")
    kickoff = pd.to_datetime(frame[kickoff_column], utc=True, errors="coerce")
    known = as_of.notna() & kickoff.notna() & (as_of < kickoff)
    if precision_column is None:
        return known
    return known & rows_with_verified_kickoff(frame, precision_column)


def kickoff_is_verified_instant(precision: object) -> bool:
    return precision == "INSTANT"


def rows_with_verified_kickoff(
    frame: pd.DataFrame,
    precision_column: str = "kickoff_precision",
) -> pd.Series:
    """False when precision is missing, DATE_ONLY, or CLOCK_WITHOUT_ZONE."""
    if precision_column not in frame.columns:
        return pd.Series(False, index=frame.index)
    return frame[precision_column].map(kickoff_is_verified_instant).fillna(False)


def team_snapshot_usable_before_cutoff(
    frame: pd.DataFrame,
    *,
    cutoff_column: str,
    as_of_column: str = "as_of",
    published_at_column: str = "published_at",
    availability_column: str = "availability",
) -> pd.Series:
    """Usable only when publication is known and both times are strictly before the cutoff.

    UNKNOWN and RECONSTRUCTED snapshots are excluded. A null ``published_at`` is excluded.
    ``as_of`` alone does not prove the figures were available.
    """
    published = pd.to_datetime(frame[published_at_column], utc=True, errors="coerce")
    as_of = pd.to_datetime(frame[as_of_column], utc=True, errors="coerce")
    cutoff = pd.to_datetime(frame[cutoff_column], utc=True, errors="coerce")
    return (
        frame[availability_column].eq("PUBLISHED")
        & published.notna()
        & as_of.notna()
        & cutoff.notna()
        & (published < cutoff)
        & (as_of < cutoff)
    )


def odds_usable_before_cutoff(
    frame: pd.DataFrame,
    *,
    cutoff_column: str,
    captured_at_column: str = "captured_at",
    timing_known_column: str = "timing_known",
) -> pd.Series:
    """Historical odds with unverified capture time stay out of point-in-time backtests."""
    captured = pd.to_datetime(frame[captured_at_column], utc=True, errors="coerce")
    cutoff = pd.to_datetime(frame[cutoff_column], utc=True, errors="coerce")
    timing_known = frame[timing_known_column].fillna(False).astype(bool)
    return timing_known & captured.notna() & cutoff.notna() & (captured < cutoff)
