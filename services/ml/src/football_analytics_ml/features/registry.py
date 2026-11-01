"""Versioned catalog of training features.

Identifiers and targets are not features. ``home_goals``, ``away_goals``, and
``match_result`` stay outside this registry.
"""

from dataclasses import asdict, dataclass

FEATURE_SCHEMA_VERSION = "1.0.0"
# 1.1.0 adds competition_name and season_name as identifier columns.
# Feature calculations are unchanged from 1.0.0.
DATASET_VERSION = "1.1.0"

IDENTIFIER_COLUMNS: tuple[str, ...] = (
    "match_id",
    "competition_id",
    "competition_name",
    "season_id",
    "season_name",
    "home_team_id",
    "away_team_id",
    "kickoff_time",
    "prediction_cutoff",
)

TARGET_COLUMNS: tuple[str, ...] = ("home_goals", "away_goals", "match_result")

_RESULTS = (
    "Finished matches with an INSTANT kickoff whose assumed availability "
    "(kickoff plus the configured delay) is strictly before the prediction cutoff. "
    "The target match is excluded. Other competitions are excluded unless they are "
    "named in competition_scope."
)
_ELO = (
    "Pre-match rating after applying only results available before the cutoff. "
    "Matches that share an availability timestamp do not update one another."
)
_STATS = (
    "MatchStatistics from the configured provider only, attached to earlier "
    "matches under the same availability delay. Providers are not mixed. "
    "The target match's statistics are excluded."
)
_SNAPSHOT = (
    "Included only when availability is PUBLISHED, publishedAt is strictly before "
    "the cutoff, and asOf is strictly before the cutoff."
)

_NULL_RATE = "Null when the team has no eligible prior matches in the window. Never stored as zero."
_NULL_COMPLETE = (
    "Null when the window is empty or any selected match lacks this statistic. "
    "Present values are not filled with zero, and a partial window is not averaged."
)
_SAMPLE = "Count of eligible prior matches in the window. Zero means none, not an imputed rate."
_STAT_SAMPLE = "Count of selected matches where this statistic was present. The average stays null unless this equals the match sample count."
_SCHEDULE_COUNT = (
    "Null when the team has no eligible prior match in scope. "
    "Zero means the team has earlier matches and none inside this window."
)


@dataclass(frozen=True)
class FeatureSpec:
    name: str
    description: str
    dtype: str
    source: str
    calculation: str
    missing_value_policy: str
    point_in_time: str

    def to_dict(self) -> dict[str, str]:
        return asdict(self)


def _spec(
    name: str,
    description: str,
    dtype: str,
    source: str,
    calculation: str,
    missing: str,
    pit: str,
) -> FeatureSpec:
    return FeatureSpec(name, description, dtype, source, calculation, missing, pit)


def _both(
    suffix: str,
    description: str,
    dtype: str,
    source: str,
    calculation: str,
    missing: str,
    pit: str,
) -> list[FeatureSpec]:
    return [
        _spec(f"home_{suffix}", f"Home team: {description}", dtype, source, calculation, missing, pit),
        _spec(f"away_{suffix}", f"Away team: {description}", dtype, source, calculation, missing, pit),
    ]


def _build_specs() -> tuple[FeatureSpec, ...]:
    specs: list[FeatureSpec] = [
        _spec(
            "home_elo",
            "Home team's venue-neutral Elo rating before the cutoff.",
            "float64",
            "Elo engine over finished results",
            "Chronological Elo with configurable initial rating, K, home advantage, and offseason regression.",
            "Always present. A team with no prior result uses the initial rating.",
            _ELO,
        ),
        _spec(
            "away_elo",
            "Away team's venue-neutral Elo rating before the cutoff.",
            "float64",
            "Elo engine over finished results",
            "Chronological Elo with configurable initial rating, K, home advantage, and offseason regression.",
            "Always present. A team with no prior result uses the initial rating.",
            _ELO,
        ),
        _spec(
            "elo_difference",
            "home_elo minus away_elo. Home advantage is not added to this difference.",
            "float64",
            "Elo engine over finished results",
            "home_elo - away_elo",
            "Always present.",
            _ELO,
        ),
        *_both(
            "form_last_5",
            "Recency-weighted points per match over up to the last 5 eligible matches, either venue.",
            "float64",
            "Finished results",
            "Weighted mean of 3/1/0 points. Default weights increase linearly toward the most recent match.",
            _NULL_RATE,
            _RESULTS,
        ),
        *_both(
            "form_last_10",
            "Recency-weighted points per match over up to the last 10 eligible matches, either venue.",
            "float64",
            "Finished results",
            "Weighted mean of 3/1/0 points. Default weights increase linearly toward the most recent match.",
            _NULL_RATE,
            _RESULTS,
        ),
        _spec(
            "form_difference",
            "home_form_last_5 minus away_form_last_5.",
            "float64",
            "Finished results",
            "home_form_last_5 - away_form_last_5",
            "Null when either side has no eligible prior match.",
            _RESULTS,
        ),
    ]

    for window, full in ((5, True), (10, False), (3, False)):
        specs.extend(
            _both(
                f"avg_goals_scored_last_{window}",
                f"Average goals scored over up to the last {window} eligible matches.",
                "float64",
                "Finished results",
                f"Mean goals scored in the last {window} eligible matches, or fewer when that is all the history.",
                _NULL_RATE,
                _RESULTS,
            )
        )
        specs.extend(
            _both(
                f"sample_count_last_{window}",
                f"Number of eligible matches used for the last-{window} block.",
                "int64",
                "Finished results",
                f"min({window}, eligible prior matches).",
                _SAMPLE,
                _RESULTS,
            )
        )
        if full:
            specs.extend(
                _both(
                    f"avg_goals_conceded_last_{window}",
                    f"Average goals conceded over up to the last {window} eligible matches.",
                    "float64",
                    "Finished results",
                    "Mean goals conceded in the window.",
                    _NULL_RATE,
                    _RESULTS,
                )
            )
            specs.extend(
                _both(
                    f"avg_points_last_{window}",
                    f"Unweighted average points over up to the last {window} eligible matches.",
                    "float64",
                    "Finished results",
                    "Mean of 3/1/0 points. This is not the recency-weighted form feature.",
                    _NULL_RATE,
                    _RESULTS,
                )
            )
            specs.extend(
                _both(
                    f"goal_difference_last_{window}",
                    f"Average goal difference over up to the last {window} eligible matches.",
                    "float64",
                    "Finished results",
                    "Mean of goals scored minus goals conceded in the window.",
                    _NULL_RATE,
                    _RESULTS,
                )
            )
            for label, calc in (
                ("win_pct", "Wins divided by matches in the window."),
                ("draw_pct", "Draws divided by matches in the window."),
                ("loss_pct", "Losses divided by matches in the window."),
            ):
                specs.extend(
                    _both(
                        f"{label}_last_{window}",
                        f"{label.replace('_', ' ')} over up to the last {window} eligible matches.",
                        "float64",
                        "Finished results",
                        calc,
                        _NULL_RATE,
                        _RESULTS,
                    )
                )

    specs.extend(
        [
            _spec(
                "home_team_home_win_pct",
                "Home team's historical win percentage in home matches before the cutoff.",
                "float64",
                "Finished results",
                "Home wins divided by eligible prior home matches, across seasons in scope.",
                "Null when the team has no eligible prior home match.",
                _RESULTS,
            ),
            _spec(
                "away_team_away_win_pct",
                "Away team's historical win percentage in away matches before the cutoff.",
                "float64",
                "Finished results",
                "Away wins divided by eligible prior away matches, across seasons in scope.",
                "Null when the team has no eligible prior away match.",
                _RESULTS,
            ),
            _spec(
                "home_team_home_avg_goals_scored",
                "Home team's average goals scored in prior home matches.",
                "float64",
                "Finished results",
                "Mean goals scored in eligible prior home matches.",
                "Null when the team has no eligible prior home match.",
                _RESULTS,
            ),
            _spec(
                "away_team_away_avg_goals_scored",
                "Away team's average goals scored in prior away matches.",
                "float64",
                "Finished results",
                "Mean goals scored in eligible prior away matches.",
                "Null when the team has no eligible prior away match.",
                _RESULTS,
            ),
            _spec(
                "home_home_sample_count",
                "Eligible prior home matches for the home team.",
                "int64",
                "Finished results",
                "Count of prior home matches inside the cutoff and competition scope.",
                _SAMPLE,
                _RESULTS,
            ),
            _spec(
                "away_away_sample_count",
                "Eligible prior away matches for the away team.",
                "int64",
                "Finished results",
                "Count of prior away matches inside the cutoff and competition scope.",
                _SAMPLE,
                _RESULTS,
            ),
        ]
    )

    specs.extend(
        _both(
            "days_since_previous_match",
            "Days between this kickoff and the team's previous eligible match.",
            "float64",
            "Finished results with INSTANT kickoffs",
            "Target kickoff minus the previous eligible kickoff, in days.",
            "Null when the team has no eligible prior match. Never zero as a substitute for missing history.",
            _RESULTS,
        )
    )
    specs.append(
        _spec(
            "rest_days_difference",
            "Home days since previous match minus the away team's days.",
            "float64",
            "Finished results with INSTANT kickoffs",
            "home_days_since_previous_match - away_days_since_previous_match",
            "Null when either side has no eligible prior match.",
            _RESULTS,
        )
    )
    for days in (7, 14, 30):
        specs.extend(
            _both(
                f"matches_last_{days}_days",
                f"Eligible matches this team played in the {days} days before kickoff.",
                "int64",
                "Finished results with INSTANT kickoffs",
                f"Count of prior eligible kickoffs in [{days} days, kickoff).",
                _SCHEDULE_COUNT,
                _RESULTS,
            )
        )
    specs.append(
        _spec(
            "matches_last_7_days_difference",
            "Home matches in the last 7 days minus the away team's count.",
            "int64",
            "Finished results with INSTANT kickoffs",
            "home_matches_last_7_days - away_matches_last_7_days",
            "Null when either side has no eligible prior match.",
            _RESULTS,
        )
    )

    for suffix, description, calculation in (
        ("avg_shots_last_5", "Average shots over up to the last 5 eligible matches.", "Complete-window mean of shots."),
        (
            "avg_shots_on_target_last_5",
            "Average shots on target over up to the last 5 eligible matches.",
            "Complete-window mean of shots on target.",
        ),
        ("avg_corners_last_5", "Average corners over up to the last 5 eligible matches.", "Complete-window mean of corners."),
    ):
        specs.extend(
            _both(
                suffix,
                description,
                "float64",
                "MatchStatistics from the configured provider",
                calculation,
                _NULL_COMPLETE,
                _STATS,
            )
        )
    specs.extend(
        _both(
            "shots_sample_count_last_5",
            "How many of the last-5 matches had a shots value from the configured provider.",
            "int64",
            "MatchStatistics from the configured provider",
            "Count of non-null shots values in the window.",
            _STAT_SAMPLE,
            _STATS,
        )
    )
    for suffix, description, calculation in (
        ("avg_xg_last_5", "Average expected goals over up to the last 5 eligible matches.", "Complete-window mean of provider xG."),
        (
            "avg_xga_last_5",
            "Average expected goals against over up to the last 5 eligible matches.",
            "Complete-window mean of provider xGA.",
        ),
        (
            "xg_difference_last_5",
            "Average xG minus xGA over up to the last 5 eligible matches.",
            "Complete-window mean of xG - xGA. A match missing either value blocks the average.",
        ),
    ):
        specs.extend(
            _both(
                suffix,
                description,
                "float64",
                "MatchStatistics from the configured provider",
                calculation,
                _NULL_COMPLETE,
                _STATS,
            )
        )
    specs.extend(
        _both(
            "xg_sample_count_last_5",
            "How many of the last-5 matches had an xG value from the configured provider.",
            "int64",
            "MatchStatistics from the configured provider",
            "Count of non-null xG values in the window.",
            _STAT_SAMPLE,
            _STATS,
        )
    )
    specs.extend(
        [
            _spec(
                "home_published_overall_ppg",
                "Home team's latest published overall points per game, when provenance allows it.",
                "float64",
                "TeamStatisticsSnapshot",
                "Latest snapshot whose publishedAt and asOf are before the cutoff. The value is the configured PPG key.",
                "Null when no snapshot meets the publication rule. Unknown and reconstructed rows are ignored.",
                _SNAPSHOT,
            ),
            _spec(
                "away_published_overall_ppg",
                "Away team's latest published overall points per game, when provenance allows it.",
                "float64",
                "TeamStatisticsSnapshot",
                "Latest snapshot whose publishedAt and asOf are before the cutoff. The value is the configured PPG key.",
                "Null when no snapshot meets the publication rule. Unknown and reconstructed rows are ignored.",
                _SNAPSHOT,
            ),
        ]
    )
    return tuple(specs)


FEATURE_SPECS: tuple[FeatureSpec, ...] = _build_specs()
FEATURE_NAMES: tuple[str, ...] = tuple(spec.name for spec in FEATURE_SPECS)
FEATURE_SPEC_BY_NAME: dict[str, FeatureSpec] = {spec.name: spec for spec in FEATURE_SPECS}

INTEGER_FEATURE_NAMES: frozenset[str] = frozenset(
    spec.name for spec in FEATURE_SPECS if spec.dtype == "int64"
)
FLOAT_FEATURE_NAMES: frozenset[str] = frozenset(spec.name for spec in FEATURE_SPECS if spec.dtype == "float64")

if len(FEATURE_NAMES) != len(set(FEATURE_NAMES)):
    raise RuntimeError("Feature registry contains duplicate names")
if set(FEATURE_NAMES) & set(TARGET_COLUMNS):
    raise RuntimeError("Feature registry overlaps target columns")
