"""Phase 4 readiness from the checks that actually ran."""

from __future__ import annotations

from typing import Any

from football_analytics_ml.audit.checks import Check, Status

LEAGUE_CRITICAL = (
    "database.read_only",
    "database.foreign_keys",
    "database.duplicate_matches",
    "database.invalid_statistics",
    "database.same_team",
    "database.unknown_semantics_goals",
    "dataset.target_ids",
    "dataset.identity_columns",
    "dataset.league_features",
    "dataset.exclusions_explained",
    "features.recalculation",
    "leakage.future_result",
    "leakage.target_result",
    "leakage.future_league",
    "leakage.availability_provenance",
    "models.probabilities",
    "models.duplicate_predictions",
    "models.prediction_ledger",
    "models.score_normalization",
    "evaluation.split_overlap",
    "evaluation.future_labels",
    "evaluation.test_selection",
    "evaluation.metric_definitions",
    "evaluation.targets",
    "evaluation.exposed_holdout",
    "evaluation.phase4_protocol",
    "reproducibility.dataset",
    "reproducibility.artifacts_preserved",
)
CROSS_EXTRA = (
    "identity.league_name_splits",
    "leakage.future_cup",
    "leakage.extra_time",
    "leakage.incomplete_history",
    "coverage.cup_uncertainty",
)


def assess_readiness(checks: list[Check], coverage: dict[str, Any]) -> dict[str, Any]:
    by_id = {item.check_id: item for item in checks}
    league = _status(by_id, LEAGUE_CRITICAL)
    cross = _status(by_id, [*LEAGUE_CRITICAL, *CROSS_EXTRA])
    cup_matches = 0
    unknown_scores = 0
    for season in coverage.get("seasons", []):
        category = season.get("category")
        if category in {"DOMESTIC_CUP", "DOMESTIC_LEAGUE_CUP", "EUROPEAN_CUP"}:
            cup_matches += int(season.get("imported_matches") or 0)
            unknown_scores += int(season.get("unknown_score_matches") or 0)
    if cup_matches == 0 and cross == "READY":
        cross = "BLOCKED"
    if cup_matches == 0 and cross == "READY_WITH_WARNINGS":
        cross = "BLOCKED"
    if unknown_scores and cross == "READY":
        cross = "READY_WITH_WARNINGS"
    return {
        "league_only_phase_4": league,
        "cross_competition_phase_4": cross,
        "cup_matches_observed": cup_matches,
        "unknown_cup_score_rows": unknown_scores,
        "exposed_test_seasons": ["2024/2025", "2025/2026"],
        "statement": _statement(league, cross, cup_matches),
    }


def _status(by_id: dict[str, Check], identifiers: list[str] | tuple[str, ...]) -> str:
    relevant = [by_id[item] for item in identifiers if item in by_id]
    missing = [item for item in identifiers if item not in by_id]
    if any(item.status is Status.FAIL for item in relevant):
        return "BLOCKED"
    if missing or any(item.status is Status.NOT_CHECKED and item.critical for item in relevant):
        return "BLOCKED"
    if any(item.status in {Status.WARNING, Status.NOT_CHECKED} for item in relevant):
        return "READY_WITH_WARNINGS"
    if relevant and all(item.status is Status.PASS for item in relevant):
        return "READY"
    return "BLOCKED"


def _statement(league: str, cross: str, cup_matches: int) -> str:
    if league == "BLOCKED":
        return "League-only Phase 4 is blocked until the failed or unrun critical checks are resolved."
    if cross == "BLOCKED" and cup_matches == 0:
        return "League-only work can continue only if its own status allows it. Cross-competition work is blocked because no cup matches were observed."
    if cross != "READY":
        return "Cross-competition modeling still has coverage, provenance, or identity warnings. A READY_WITH_WARNINGS league status is not a claim that cup history is complete."
    return "Both tracks passed the critical checks that ran. Published test seasons remain exposed and must not be used for retuning."
