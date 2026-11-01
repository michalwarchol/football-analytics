"""Competition and season coverage from PostgreSQL.

A missing cup season is unknown history. It is not reported as zero matches played.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy.engine import Engine

from football_analytics_ml.audit.checks import Check, passed, warning
from football_analytics_ml.audit.sqlutil import fetch_all

TARGET_CATEGORIES = frozenset({"DOMESTIC_LEAGUE"})
CUP_CATEGORIES = frozenset({"DOMESTIC_CUP", "DOMESTIC_LEAGUE_CUP", "EUROPEAN_CUP", "EUROPEAN_QUALIFICATION", "DOMESTIC_SUPER_CUP"})


def audit_coverage(engine: Engine) -> tuple[list[Check], dict[str, Any]]:
    seasons = fetch_all(
        engine,
        """
        SELECT
          c.id::text AS competition_id,
          c.name AS competition_name,
          c.country AS country,
          c.type::text AS competition_type,
          c.category::text AS category,
          s.id::text AS season_id,
          s.name AS season_name,
          COUNT(m.id) AS imported_matches,
          COUNT(*) FILTER (WHERE m.status::text = 'FINISHED') AS finished_matches,
          COUNT(*) FILTER (
            WHERE m.status::text = 'FINISHED' AND m."homeGoals" IS NOT NULL AND m."awayGoals" IS NOT NULL
          ) AS valid_result_matches,
          COUNT(*) FILTER (WHERE m."kickoffPrecision"::text = 'INSTANT') AS reliable_kickoff_matches,
          COUNT(*) FILTER (
            WHERE m."scoreSemantics"::text = 'REGULATION'
               OR (m."scoreSemantics" IS NULL AND c.category::text = 'DOMESTIC_LEAGUE'
                   AND m."homeGoals" IS NOT NULL AND m."awayGoals" IS NOT NULL)
          ) AS regulation_score_matches,
          COUNT(*) FILTER (WHERE m."scoreSemantics"::text = 'UNKNOWN') AS unknown_score_matches,
          COUNT(*) FILTER (WHERE m."scoreSemantics"::text = 'AFTER_EXTRA_TIME') AS after_extra_time_matches,
          COUNT(*) FILTER (WHERE m."scoreSemantics"::text = 'SHOOTOUT') AS shootout_matches,
          COUNT(*) FILTER (WHERE m."scoreSemantics" IS NULL AND c.category::text IS DISTINCT FROM 'DOMESTIC_LEAGUE') AS cup_without_semantics,
          COUNT(*) FILTER (WHERE m."neutralVenue" IS TRUE OR m."noHomeAway" IS TRUE) AS neutral_matches,
          COUNT(*) FILTER (WHERE m.status::text = 'FINISHED' AND stat.xg_teams = 2) AS matches_with_xg,
          COUNT(*) FILTER (WHERE m.status::text = 'FINISHED' AND stat.xga_teams = 2) AS matches_with_xga,
          COUNT(*) FILTER (WHERE m.status::text = 'FINISHED' AND stat.shot_teams = 2) AS matches_with_shots,
          COUNT(*) FILTER (WHERE m.status::text = 'FINISHED' AND stat.sot_teams = 2) AS matches_with_shots_on_target,
          COUNT(*) FILTER (WHERE m.status::text = 'FINISHED' AND stat.corner_teams = 2) AS matches_with_corners
        FROM "Competition" c
        JOIN "Season" s ON s."competitionId" = c.id
        LEFT JOIN "Match" m ON m."seasonId" = s.id
        LEFT JOIN LATERAL (
          SELECT
            COUNT(*) FILTER (WHERE ms."xG" IS NOT NULL) AS xg_teams,
            COUNT(*) FILTER (WHERE ms."xGA" IS NOT NULL) AS xga_teams,
            COUNT(*) FILTER (WHERE ms.shots IS NOT NULL) AS shot_teams,
            COUNT(*) FILTER (WHERE ms."shotsOnTarget" IS NOT NULL) AS sot_teams,
            COUNT(*) FILTER (WHERE ms.corners IS NOT NULL) AS corner_teams
          FROM "MatchStatistics" ms
          JOIN "DataSource" ds ON ds.id = ms."dataSourceId"
          WHERE ms."matchId" = m.id AND ds.identifier = 'footystats'
        ) stat ON TRUE
        GROUP BY c.id, c.name, c.country, c.type, c.category, s.id, s.name
        ORDER BY c.name, s.name
        """,
    )
    checkpoints = fetch_all(
        engine,
        """
        SELECT DISTINCT ON ("competitionName", "seasonName", category)
          "competitionName" AS competition_name,
          "seasonName" AS season_name,
          category::text AS category,
          status::text AS status,
          "providerTotalResults" AS provider_total,
          "recordsPersisted" AS records_persisted,
          "pagesExpected" AS pages_expected,
          "pagesCompleted" AS pages_completed
        FROM "HistoricalImportCheckpoint"
        ORDER BY "competitionName", "seasonName", category, "updatedAt" DESC
        """,
    )
    by_key = {
        (row["competition_name"], row["season_name"], row["category"]): row
        for row in checkpoints
    }
    reported: list[dict[str, Any]] = []
    for row in seasons:
        match_checkpoint = by_key.get((row["competition_name"], row["season_name"], "MATCHES"))
        expected = None if match_checkpoint is None else match_checkpoint["provider_total"]
        category = row["category"]
        imported = int(row["imported_matches"])
        assessment = _assess(row, expected, match_checkpoint)
        reported.append(
            {
                **{key: row[key] for key in row},
                "expected_matches": expected,
                "expected_source": None if expected is None else "checkpoint.providerTotalResults",
                "checkpoint_status": None if match_checkpoint is None else match_checkpoint["status"],
                "fixture_coverage": assessment["fixture"],
                "statistical_coverage": assessment["statistical"],
                "coverage_note": assessment["note"],
            }
        )
    incomplete = [row for row in reported if row["fixture_coverage"] != "complete" or row["statistical_coverage"] not in {"complete", "not_applicable"}]
    league_gaps = [
        row
        for row in reported
        if row["category"] in TARGET_CATEGORIES
        and row["expected_matches"] is not None
        and int(row["imported_matches"]) != int(row["expected_matches"])
    ]
    cup_unknown = [row for row in reported if row["category"] in CUP_CATEGORIES and int(row["unknown_score_matches"]) > 0]
    empty_cups = [row for row in reported if row["category"] in CUP_CATEGORIES and int(row["imported_matches"]) == 0]
    checks: list[Check] = []
    if league_gaps:
        checks.append(
            warning(
                "coverage.league_expected_count",
                "A domestic-league season does not match the provider total stored on its checkpoint.",
                affected_count=len(league_gaps),
                record_ids=[row["season_id"] for row in league_gaps],
                evidence={
                    "seasons": [
                        {
                            "competition": row["competition_name"],
                            "season": row["season_name"],
                            "imported": row["imported_matches"],
                            "expected": row["expected_matches"],
                            "finished": row["finished_matches"],
                        }
                        for row in league_gaps
                    ]
                },
                recommended_action="Compare the checkpoint total with stored statuses before treating the season as complete.",
            )
        )
    else:
        checks.append(
            passed(
                "coverage.league_expected_count",
                "Every domestic-league season with a known provider total matches the imported match count.",
            )
        )
    unfinished_leagues = [
        row
        for row in reported
        if row["category"] in TARGET_CATEGORIES and int(row["imported_matches"]) != int(row["finished_matches"])
    ]
    if unfinished_leagues:
        checks.append(
            warning(
                "coverage.league_unfinished",
                "A domestic-league season still contains matches that are not finished. They stay out of the training labels.",
                affected_count=len(unfinished_leagues),
                record_ids=[row["season_id"] for row in unfinished_leagues],
                evidence={
                    "seasons": [
                        {
                            "competition": row["competition_name"],
                            "season": row["season_name"],
                            "imported": row["imported_matches"],
                            "finished": row["finished_matches"],
                        }
                        for row in unfinished_leagues
                    ]
                },
                recommended_action="Keep unfinished matches out of labels. Do not invent results for a curtailed or ongoing season.",
                severity="minor",
            )
        )
    else:
        checks.append(passed("coverage.league_unfinished", "Every imported domestic-league match is finished."))
    if cup_unknown or empty_cups:
        checks.append(
            warning(
                "coverage.cup_uncertainty",
                "Cup fixture storage is not the same thing as regulation-time statistical coverage. Unknown scores and seasons without rows stay uncertain.",
                affected_count=len(cup_unknown) + len(empty_cups),
                record_ids=[row["season_id"] for row in (empty_cups + cup_unknown)[:15]],
                evidence={
                    "cup_seasons": sum(1 for row in reported if row["category"] in CUP_CATEGORIES),
                    "seasons_with_unknown_scores": len(cup_unknown),
                    "seasons_with_no_imported_matches": len(empty_cups),
                    "unknown_score_matches": sum(int(row["unknown_score_matches"]) for row in reported),
                },
                recommended_action="Use regulation-time features only where score semantics are known. Do not fill a missing cup season with zero matches played.",
            )
        )
    else:
        checks.append(passed("coverage.cup_uncertainty", "Imported cup seasons have no UNKNOWN score rows and no empty seasons."))
    league_stat_gaps = [
        row
        for row in reported
        if row["category"] in TARGET_CATEGORIES and row["statistical_coverage"] != "complete"
    ]
    if league_stat_gaps:
        checks.append(
            warning(
                "coverage.league_statistics",
                "A domestic-league season is missing xG, xGA, shots, shots on target, or corners on at least one finished match.",
                affected_count=len(league_stat_gaps),
                record_ids=[row["season_id"] for row in league_stat_gaps],
                evidence={
                    "seasons": [
                        {
                            "competition": row["competition_name"],
                            "season": row["season_name"],
                            "finished": row["finished_matches"],
                            "xg": row["matches_with_xg"],
                            "shots": row["matches_with_shots"],
                            "shots_on_target": row["matches_with_shots_on_target"],
                            "corners": row["matches_with_corners"],
                        }
                        for row in league_stat_gaps
                    ]
                },
                recommended_action="Leave the missing statistic null. Do not borrow it from another provider.",
            )
        )
    else:
        checks.append(passed("coverage.league_statistics", "Finished domestic-league matches have xG, xGA, shots, shots on target, and corners for both teams."))
    cup_rows = fetch_all(
        engine,
        """
        SELECT
          c.name AS competition_name,
          s.name AS season_name,
          m.status::text AS status,
          COALESCE(m."scoreSemantics"::text, 'NULL') AS score_semantics,
          (m."homeGoals" IS NOT NULL AND m."awayGoals" IS NOT NULL) AS goals_known,
          COUNT(*) AS matches
        FROM "Competition" c
        JOIN "Season" s ON s."competitionId" = c.id
        JOIN "Match" m ON m."seasonId" = s.id
        WHERE c.category::text IN ('DOMESTIC_CUP', 'DOMESTIC_LEAGUE_CUP', 'EUROPEAN_CUP', 'EUROPEAN_QUALIFICATION', 'DOMESTIC_SUPER_CUP')
        GROUP BY 1, 2, 3, 4, 5
        ORDER BY 1, 2, 3
        """,
    )
    cup_classes: dict[str, int] = {}
    cup_by_season: list[dict[str, Any]] = []
    for row in cup_rows:
        known = bool(row["goals_known"])
        cup_class = classify_cup_match(
            str(row["status"]),
            str(row["score_semantics"]),
            0 if known else None,
            0 if known else None,
        )
        matches = int(row["matches"])
        cup_classes[cup_class] = cup_classes.get(cup_class, 0) + matches
        cup_by_season.append(
            {
                "competition": row["competition_name"],
                "season": row["season_name"],
                "status": row["status"],
                "score_semantics": row["score_semantics"],
                "score_known": known,
                "cup_class": cup_class,
                "matches": matches,
            }
        )
    payload = {
        "seasons": reported,
        "incomplete_or_uncertain_seasons": len(incomplete),
        "checkpoints": len(checkpoints),
        "cup_score_classes": cup_classes,
        "cup_score_breakdown": cup_by_season,
    }
    return checks, payload


UNPLAYED_STATUSES = frozenset({"CANCELLED", "POSTPONED", "ABANDONED", "SCHEDULED", "UNKNOWN"})


def classify_cup_match(status: str, score_semantics: str | None, home_goals: Any, away_goals: Any) -> str:
    """Separate unplayed fixtures from completed matches whose regulation score is unknown."""
    semantics = None if score_semantics in {None, "NULL"} else score_semantics
    if status in UNPLAYED_STATUSES:
        return "unplayed_fixture"
    if status == "FINISHED" and semantics == "AFTER_EXTRA_TIME" and home_goals is not None and away_goals is not None:
        return "extra_time"
    if status == "FINISHED" and semantics == "SHOOTOUT" and home_goals is not None and away_goals is not None:
        return "shootout"
    if status == "FINISHED" and semantics == "REGULATION" and home_goals is not None and away_goals is not None:
        return "completed_regulation_score"
    if status == "FINISHED" and (semantics in {None, "UNKNOWN"} or home_goals is None or away_goals is None):
        return "completed_unknown_regulation_score"
    return "insufficient_provider_information"


def _assess(row: dict[str, Any], expected: Any, checkpoint: dict[str, Any] | None) -> dict[str, str]:
    imported = int(row["imported_matches"])
    category = row["category"]
    if imported == 0 and checkpoint is None:
        return {
            "fixture": "uncertain",
            "statistical": "uncertain",
            "note": "No stored matches and no checkpoint. This is not evidence that the season had zero matches.",
        }
    if imported == 0:
        return {
            "fixture": "not_imported",
            "statistical": "not_imported",
            "note": "The checkpoint exists and no match rows are stored.",
        }
    fixture = "complete"
    notes: list[str] = []
    if expected is None:
        fixture = "uncertain_total"
        notes.append("The provider total is unknown, so imported rows are not a completeness claim.")
    elif int(expected) != imported:
        fixture = "partial"
        notes.append("Imported matches differ from the checkpoint provider total.")
    if int(row["finished_matches"]) != imported or int(row["valid_result_matches"]) != int(row["finished_matches"]):
        if category in TARGET_CATEGORIES and int(row["unknown_score_matches"]) == 0:
            fixture = "partial"
            notes.append("Not every imported match is a finished match with both scores.")
    if int(row["reliable_kickoff_matches"]) != imported:
        fixture = "partial"
        notes.append("Not every kickoff is an INSTANT timestamp.")
    finished = int(row["finished_matches"])
    stats_complete = finished > 0 and all(
        int(row[name]) == finished
        for name in (
            "matches_with_xg",
            "matches_with_xga",
            "matches_with_shots",
            "matches_with_shots_on_target",
            "matches_with_corners",
        )
    )
    if category in CUP_CATEGORIES:
        statistical = "complete" if stats_complete and int(row["unknown_score_matches"]) == 0 else "partial"
        if int(row["unknown_score_matches"]):
            notes.append("Fixture rows are stored, but some scores are UNKNOWN and are not regulation-time goals.")
        if int(row["regulation_score_matches"]) != finished:
            notes.append("Statistical coverage is narrower than fixture coverage.")
    else:
        statistical = "complete" if stats_complete else "partial"
        if not stats_complete:
            notes.append("At least one finished match is missing a core match statistic.")
    if not notes:
        notes.append("Imported fixtures and core statistics agree with the known provider total.")
    return {"fixture": fixture, "statistical": statistical, "note": " ".join(notes)}
