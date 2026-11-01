"""Database integrity and team-identity checks. Statements are read-only."""

from __future__ import annotations

from typing import Any

from sqlalchemy.engine import Engine

from football_analytics_ml.audit.checks import Check, failed, passed, sample_ids, warning
from football_analytics_ml.audit.classify import same_instant_group_kind
from football_analytics_ml.audit.sqlutil import fetch_all, scalar

REQUIRED_FOREIGN_KEYS = (
    ('"Season"', "Competition"),
    ('"Match"', "Season"),
    ('"Match"', "Team"),
    ('"MatchStatistics"', "Match"),
    ('"ProviderEntityMapping"', "DataSource"),
    ('"TeamStatisticsSnapshot"', "Team"),
    ('"OddsSnapshot"', "Match"),
    ('"HistoricalImportCheckpoint"', "DataSource"),
    ('"TeamMappingReview"', "DataSource"),
)


def audit_database(engine: Engine) -> tuple[list[Check], dict[str, Any]]:
    checks: list[Check] = []
    payload: dict[str, Any] = {}

    default_setting = str(scalar(engine, "SHOW default_transaction_read_only"))
    transaction_setting = str(scalar(engine, "SHOW transaction_read_only"))
    read_only = default_setting == "on" and transaction_setting == "on"
    evidence = {"default_transaction_read_only": default_setting, "transaction_read_only": transaction_setting}
    if read_only:
        checks.append(passed("database.read_only", "The PostgreSQL transaction is read-only.", evidence=evidence))
    else:
        checks.append(
            failed(
                "database.read_only",
                "The PostgreSQL transaction is not read-only.",
                evidence=evidence,
                recommended_action="Open the audit connection with session characteristics READ ONLY and commit that setting before the pool can roll it back.",
            )
        )

    foreign_keys = fetch_all(
        engine,
        """
        SELECT c.conrelid::regclass::text AS table_name, pg_get_constraintdef(c.oid) AS definition
        FROM pg_constraint c
        JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE c.contype = 'f' AND n.nspname = 'public'
        ORDER BY 1, 2
        """,
    )
    missing = [
        f"{table} -> {target}"
        for table, target in REQUIRED_FOREIGN_KEYS
        if not any(row["table_name"] == table and target in str(row["definition"]) for row in foreign_keys)
    ]
    orphan_counts = {
        "matches_without_season": int(scalar(engine, 'SELECT COUNT(*) FROM "Match" m LEFT JOIN "Season" s ON s.id = m."seasonId" WHERE s.id IS NULL')),
        "matches_without_home_team": int(scalar(engine, 'SELECT COUNT(*) FROM "Match" m LEFT JOIN "Team" t ON t.id = m."homeTeamId" WHERE t.id IS NULL')),
        "matches_without_away_team": int(scalar(engine, 'SELECT COUNT(*) FROM "Match" m LEFT JOIN "Team" t ON t.id = m."awayTeamId" WHERE t.id IS NULL')),
        "seasons_without_competition": int(scalar(engine, 'SELECT COUNT(*) FROM "Season" s LEFT JOIN "Competition" c ON c.id = s."competitionId" WHERE c.id IS NULL')),
        "statistics_without_match": int(scalar(engine, 'SELECT COUNT(*) FROM "MatchStatistics" ms LEFT JOIN "Match" m ON m.id = ms."matchId" WHERE m.id IS NULL')),
        "statistics_for_other_team": int(
            scalar(
                engine,
                """
                SELECT COUNT(*)
                FROM "MatchStatistics" ms
                JOIN "Match" m ON m.id = ms."matchId"
                WHERE ms."teamId" <> m."homeTeamId" AND ms."teamId" <> m."awayTeamId"
                """,
            )
        ),
    }
    payload["foreign_keys"] = {"defined": len(foreign_keys), "missing_required": missing, "orphans": orphan_counts}
    if missing or any(orphan_counts.values()):
        checks.append(
            failed(
                "database.foreign_keys",
                "A required foreign key is missing or a child row has no parent.",
                affected_count=len(missing) + sum(orphan_counts.values()),
                evidence=payload["foreign_keys"],
                recommended_action="Restore the Prisma foreign keys and inspect the orphan rows before training.",
            )
        )
    else:
        checks.append(passed("database.foreign_keys", "Required foreign keys exist and no orphan rows were found.", evidence=payload["foreign_keys"]))

    checks.extend(_duplicates(engine, payload))
    checks.extend(_results_and_stats(engine, payload))
    checks.extend(_mappings(engine, payload))
    checks.extend(_identity(engine, payload))
    return checks, payload


def _duplicates(engine: Engine, payload: dict[str, Any]) -> list[Check]:
    provider_dupes = fetch_all(
        engine,
        """
        SELECT "dataSourceId"::text AS data_source_id, "entityType"::text AS entity_type, "externalId" AS external_id, COUNT(*) AS rows
        FROM "ProviderEntityMapping"
        GROUP BY 1, 2, 3
        HAVING COUNT(*) > 1
        ORDER BY rows DESC
        LIMIT 20
        """,
    )
    same_instant = fetch_all(
        engine,
        """
        WITH sides AS (
          SELECT id::text AS match_id, "kickoffTime" AS kickoff_time, "homeTeamId" AS team_id,
                 "fixtureKey" AS fixture_key, status::text AS status
          FROM "Match"
          UNION ALL
          SELECT id::text, "kickoffTime", "awayTeamId", "fixtureKey", status::text
          FROM "Match"
        )
        SELECT team_id::text AS team_id, kickoff_time,
               array_agg(match_id ORDER BY match_id) AS match_ids,
               array_agg(fixture_key ORDER BY match_id) AS fixture_keys,
               array_agg(status ORDER BY match_id) AS statuses,
               COUNT(*) AS matches
        FROM sides
        GROUP BY team_id, kickoff_time
        HAVING COUNT(*) > 1
        ORDER BY kickoff_time, team_id
        """,
    )
    suspicious: list[dict[str, Any]] = []
    distinct_fixtures = 0
    for row in same_instant:
        kind = same_instant_group_kind(list(row["fixture_keys"]), list(row["statuses"]))
        item = {
            "team_id": row["team_id"],
            "kickoff_time": row["kickoff_time"],
            "match_ids": list(row["match_ids"]),
            "fixture_keys": list(row["fixture_keys"]),
            "kind": kind,
        }
        if kind == "distinct_fixture_keys":
            distinct_fixtures += 1
        else:
            suspicious.append(item)
    payload["duplicates"] = {
        "provider_mapping_duplicates": provider_dupes,
        "same_instant_groups": len(same_instant),
        "distinct_fixture_key_groups": distinct_fixtures,
        "suspicious_same_instant_groups": suspicious[:20],
    }
    checks: list[Check] = []
    if provider_dupes:
        checks.append(
            failed(
                "database.duplicate_provider_mappings",
                "A provider entity id maps to more than one row.",
                affected_count=len(provider_dupes),
                record_ids=[str(row["external_id"]) for row in provider_dupes],
                evidence={"duplicates": provider_dupes},
                recommended_action="Inspect ProviderEntityMapping. The unique key should already prevent this.",
            )
        )
    else:
        checks.append(passed("database.duplicate_provider_mappings", "Provider entity ids are unique per source and entity type."))
    if suspicious:
        checks.append(
            failed(
                "database.duplicate_matches",
                "A team has two matches at the same kickoff without distinct provider fixture keys.",
                affected_count=len(suspicious),
                record_ids=sample_ids([match_id for row in suspicious for match_id in row["match_ids"]]),
                evidence={"groups": suspicious[:10], "replay_groups_not_flagged": distinct_fixtures},
                recommended_action="Review the listed matches. Do not delete a cup replay that has its own provider match id.",
            )
        )
    else:
        checks.append(
            passed(
                "database.duplicate_matches",
                "No suspicious same-kickoff team overlaps were found. Distinct fixture keys were kept as separate matches.",
                evidence={"replay_or_distinct_fixture_groups": distinct_fixtures},
            )
        )
    return checks


def _results_and_stats(engine: Engine, payload: dict[str, Any]) -> list[Check]:
    issues = fetch_all(
        engine,
        """
        SELECT id::text AS match_id, 'negative_goals' AS issue
        FROM "Match" WHERE "homeGoals" < 0 OR "awayGoals" < 0
        UNION ALL
        SELECT id::text, 'same_team' FROM "Match" WHERE "homeTeamId" = "awayTeamId"
        UNION ALL
        SELECT id::text, 'finished_without_score'
        FROM "Match"
        WHERE status::text = 'FINISHED' AND ("homeGoals" IS NULL OR "awayGoals" IS NULL)
          AND ("scoreSemantics" IS NULL OR "scoreSemantics"::text <> 'UNKNOWN')
        UNION ALL
        SELECT id::text, 'unknown_semantics_with_goals'
        FROM "Match"
        WHERE "scoreSemantics"::text = 'UNKNOWN' AND ("homeGoals" IS NOT NULL OR "awayGoals" IS NOT NULL)
        UNION ALL
        SELECT id::text, 'negative_extra_time'
        FROM "Match" WHERE "extraTimeMinutes" < 0 OR "penaltyHomeGoals" < 0 OR "penaltyAwayGoals" < 0
        """,
    )
    stat_issues = fetch_all(
        engine,
        """
        SELECT id::text AS statistic_id, 'negative_statistic' AS issue
        FROM "MatchStatistics"
        WHERE shots < 0 OR "shotsOnTarget" < 0 OR corners < 0 OR "xG" < 0 OR "xGA" < 0
           OR fouls < 0 OR "yellowCards" < 0 OR "redCards" < 0 OR possession < 0 OR possession > 100
        UNION ALL
        SELECT id::text, 'shots_on_target_above_shots'
        FROM "MatchStatistics"
        WHERE shots IS NOT NULL AND "shotsOnTarget" IS NOT NULL AND "shotsOnTarget" > shots
        """,
    )
    status_rows = fetch_all(
        engine,
        """
        SELECT status::text AS status, "kickoffPrecision"::text AS kickoff_precision, COUNT(*) AS matches
        FROM "Match"
        GROUP BY 1, 2
        ORDER BY 1, 2
        """,
    )
    inconsistent_count = int(
        scalar(
            engine,
            """
            SELECT COUNT(*)
            FROM "Match"
            WHERE status::text IN ('CANCELLED', 'POSTPONED', 'ABANDONED')
              AND ("homeGoals" IS NOT NULL OR "awayGoals" IS NOT NULL)
            """,
        )
    )
    inconsistent = fetch_all(
        engine,
        """
        SELECT id::text AS match_id, status::text AS status, "homeGoals" AS home_goals, "awayGoals" AS away_goals
        FROM "Match"
        WHERE status::text IN ('CANCELLED', 'POSTPONED', 'ABANDONED')
          AND ("homeGoals" IS NOT NULL OR "awayGoals" IS NOT NULL)
        ORDER BY id
        LIMIT 15
        """,
    )
    cancelled_scores = fetch_all(
        engine,
        """
        SELECT "homeGoals" AS home_goals, "awayGoals" AS away_goals, COUNT(*) AS matches
        FROM "Match"
        WHERE status::text IN ('CANCELLED', 'POSTPONED', 'ABANDONED')
          AND ("homeGoals" IS NOT NULL OR "awayGoals" IS NOT NULL)
        GROUP BY 1, 2
        ORDER BY matches DESC
        """,
    )
    payload["results"] = {
        "match_issues": _group_issues(issues, "match_id"),
        "statistic_issues": _group_issues(stat_issues, "statistic_id"),
        "status_and_precision": status_rows,
        "unfinished_with_scores": inconsistent,
        "unfinished_with_scores_count": inconsistent_count,
        "unfinished_score_pairs": cancelled_scores,
    }
    checks: list[Check] = []
    negative = [row for row in issues if row["issue"] in {"negative_goals", "negative_extra_time"}]
    same_team = [row for row in issues if row["issue"] == "same_team"]
    unknown_goals = [row for row in issues if row["issue"] == "unknown_semantics_with_goals"]
    finished_missing = [row for row in issues if row["issue"] == "finished_without_score"]
    if negative or stat_issues:
        checks.append(
            failed(
                "database.invalid_statistics",
                "A score, extra-time field, or match statistic is outside its valid range.",
                affected_count=len(negative) + len(stat_issues),
                record_ids=sample_ids([row["match_id"] for row in negative] + [row["statistic_id"] for row in stat_issues]),
                evidence={"matches": negative[:10], "statistics": stat_issues[:10]},
                recommended_action="Leave the rows in place and correct them in a later import. Do not replace a missing value with zero.",
            )
        )
    else:
        checks.append(passed("database.invalid_statistics", "Stored scores and match statistics are inside the documented ranges."))
    if same_team:
        checks.append(
            failed(
                "database.same_team",
                "A match lists the same team as home and away.",
                affected_count=len(same_team),
                record_ids=[row["match_id"] for row in same_team],
                recommended_action="Review the provider payload before using the match as a label or a feature.",
            )
        )
    else:
        checks.append(passed("database.same_team", "No match lists the same home and away team."))
    if unknown_goals:
        checks.append(
            failed(
                "database.unknown_semantics_goals",
                "UNKNOWN score semantics still have goal columns filled. Those columns are reserved for regulation-time scores.",
                affected_count=len(unknown_goals),
                record_ids=[row["match_id"] for row in unknown_goals],
                recommended_action="Move the provider total to reported goals and set homeGoals and awayGoals back to null.",
            )
        )
    else:
        checks.append(
            passed(
                "database.unknown_semantics_goals",
                "Rows with UNKNOWN score semantics do not store regulation-time goals.",
            )
        )
    if finished_missing:
        checks.append(
            warning(
                "database.finished_without_score",
                "A FINISHED match has no goal columns and its score semantics are not UNKNOWN.",
                affected_count=len(finished_missing),
                record_ids=[row["match_id"] for row in finished_missing],
                recommended_action="Confirm whether the provider omitted the score or the semantics should be UNKNOWN.",
            )
        )
    else:
        checks.append(passed("database.finished_without_score", "FINISHED matches either have scores or are explicitly UNKNOWN."))
    if inconsistent_count:
        pairs = ", ".join(
            f"{row['home_goals']}-{row['away_goals']} ({row['matches']})" for row in cancelled_scores
        )
        checks.append(
            warning(
                "database.inconsistent_status",
                "A cancelled, postponed, or abandoned match still has a score. "
                f"Score pairs: {pairs}. A stored zero is not a missing result.",
                affected_count=inconsistent_count,
                record_ids=[row["match_id"] for row in inconsistent],
                evidence={"rows": inconsistent, "score_pairs": cancelled_scores},
                recommended_action="Set the goal columns back to null on matches that were not played. The label rule already excludes them because the status is not FINISHED.",
            )
        )
    else:
        checks.append(passed("database.inconsistent_status", "Cancelled, postponed, and abandoned matches do not carry scores."))
    null_kickoff = int(scalar(engine, 'SELECT COUNT(*) FROM "Match" WHERE "kickoffTime" IS NULL'))
    if null_kickoff:
        checks.append(
            failed(
                "database.kickoff",
                "A match has no kickoff timestamp.",
                affected_count=null_kickoff,
                recommended_action="A kickoff is required. Inspect the raw payload before repairing the row.",
            )
        )
    else:
        checks.append(
            passed(
                "database.kickoff",
                "Every match has a kickoff timestamp. Precision is reported separately and DATE_ONLY is not treated as verified.",
                evidence={"status_and_precision": status_rows},
            )
        )
    return checks


def _mappings(engine: Engine, payload: dict[str, Any]) -> list[Check]:
    broken = fetch_all(
        engine,
        """
        SELECT id::text AS mapping_id, "entityType"::text AS entity_type, "externalId" AS external_id
        FROM "ProviderEntityMapping"
        WHERE (
            (CASE WHEN "competitionId" IS NOT NULL THEN 1 ELSE 0 END)
          + (CASE WHEN "seasonId" IS NOT NULL THEN 1 ELSE 0 END)
          + (CASE WHEN "teamId" IS NOT NULL THEN 1 ELSE 0 END)
          + (CASE WHEN "playerId" IS NOT NULL THEN 1 ELSE 0 END)
          + (CASE WHEN "matchId" IS NOT NULL THEN 1 ELSE 0 END)
        ) <> 1
        OR ("entityType"::text = 'TEAM' AND "teamId" IS NULL)
        OR ("entityType"::text = 'MATCH' AND "matchId" IS NULL)
        OR ("entityType"::text = 'COMPETITION' AND "competitionId" IS NULL)
        OR ("entityType"::text = 'SEASON' AND "seasonId" IS NULL)
        OR ("entityType"::text = 'PLAYER' AND "playerId" IS NULL)
        ORDER BY id
        LIMIT 20
        """,
    )
    payload["mapping_shape"] = broken
    if broken:
        return [
            failed(
                "database.mapping_shape",
                "A provider mapping does not point at exactly one entity of the declared type.",
                affected_count=len(broken),
                record_ids=[row["mapping_id"] for row in broken],
                evidence={"rows": broken},
                recommended_action="Repair the mapping so one external id points at one internal row.",
            )
        ]
    return [passed("database.mapping_shape", "Each provider mapping points at one entity of the declared type.")]


def _identity(engine: Engine, payload: dict[str, Any]) -> list[Check]:
    reviews = fetch_all(
        engine,
        """
        SELECT status::text AS status, COUNT(*) AS reviews
        FROM "TeamMappingReview"
        GROUP BY 1
        ORDER BY 1
        """,
    )
    pending = fetch_all(
        engine,
        """
        SELECT r.id::text AS review_id, r."externalId" AS external_id, r."observedName" AS observed_name,
               r.status::text AS status, r.reason, r."candidateTeamId"::text AS candidate_team_id
        FROM "TeamMappingReview" r
        WHERE r.status::text IN ('PENDING', 'CONFLICT')
        ORDER BY r.status, r."observedName", r.id
        """,
    )
    target_pending = fetch_all(
        engine,
        """
        SELECT DISTINCT r.id::text AS review_id, r."externalId" AS external_id, r."observedName" AS observed_name,
               r.status::text AS status, t.id::text AS team_id, t.name AS team_name
        FROM "TeamMappingReview" r
        JOIN "Team" t ON t.id = r."candidateTeamId" OR lower(t.name) = lower(r."observedName")
        JOIN "Match" m ON m."homeTeamId" = t.id OR m."awayTeamId" = t.id
        JOIN "Season" s ON s.id = m."seasonId"
        JOIN "Competition" c ON c.id = s."competitionId"
        WHERE r.status::text IN ('PENDING', 'CONFLICT')
          AND c.category::text = 'DOMESTIC_LEAGUE'
        ORDER BY status, observed_name
        """,
    )
    duplicate_names = fetch_all(
        engine,
        """
        SELECT lower(name) AS normalized_name, COALESCE(country, '') AS country,
               COUNT(*) AS teams, array_agg(id::text ORDER BY id) AS team_ids, array_agg(name ORDER BY id) AS names
        FROM "Team"
        GROUP BY 1, 2
        HAVING COUNT(*) > 1
        ORDER BY teams DESC, normalized_name
        LIMIT 30
        """,
    )
    multi_competition = fetch_all(
        engine,
        """
        WITH appearances AS (
          SELECT m."homeTeamId" AS team_id, c.id AS competition_id, c.name AS competition_name, c.category::text AS category
          FROM "Match" m
          JOIN "Season" s ON s.id = m."seasonId"
          JOIN "Competition" c ON c.id = s."competitionId"
          UNION
          SELECT m."awayTeamId", c.id, c.name, c.category::text
          FROM "Match" m
          JOIN "Season" s ON s.id = m."seasonId"
          JOIN "Competition" c ON c.id = s."competitionId"
        )
        SELECT t.id::text AS team_id, t.name AS team_name,
               COUNT(DISTINCT competition_id) AS competitions,
               array_agg(DISTINCT competition_name ORDER BY competition_name) AS competition_names
        FROM appearances a
        JOIN "Team" t ON t.id = a.team_id
        GROUP BY t.id, t.name
        HAVING COUNT(DISTINCT competition_id) > 1
        ORDER BY competitions DESC, t.name
        """,
    )
    split_clubs = fetch_all(
        engine,
        """
        WITH league_teams AS (
          SELECT DISTINCT t.id AS team_id, lower(t.name) AS normalized_name, t.name
          FROM "Team" t
          JOIN "Match" m ON m."homeTeamId" = t.id OR m."awayTeamId" = t.id
          JOIN "Season" s ON s.id = m."seasonId"
          JOIN "Competition" c ON c.id = s."competitionId"
          WHERE c.category::text = 'DOMESTIC_LEAGUE'
        )
        SELECT normalized_name, COUNT(DISTINCT team_id) AS team_rows,
               array_agg(DISTINCT team_id::text ORDER BY team_id::text) AS team_ids,
               array_agg(DISTINCT name ORDER BY name) AS names
        FROM league_teams
        GROUP BY normalized_name
        HAVING COUNT(DISTINCT team_id) > 1
        ORDER BY normalized_name
        """,
    )
    payload["team_identity"] = {
        "review_counts": reviews,
        "pending_or_conflict": len(pending),
        "pending_or_conflict_touching_league_teams": target_pending,
        "duplicate_canonical_names": duplicate_names,
        "teams_in_several_competitions": len(multi_competition),
        "league_name_splits": split_clubs,
        "multi_competition_sample": [
            {"team_id": row["team_id"], "team_name": row["team_name"], "competitions": list(row["competition_names"])}
            for row in multi_competition[:15]
        ],
    }
    checks: list[Check] = []
    if split_clubs:
        checks.append(
            failed(
                "identity.league_name_splits",
                "The same league club name is stored as more than one canonical team.",
                affected_count=len(split_clubs),
                record_ids=sample_ids([team_id for row in split_clubs for team_id in row["team_ids"]]),
                evidence={"splits": split_clubs},
                recommended_action="Review the provider ids. Do not merge rows on the name alone.",
            )
        )
    else:
        checks.append(
            passed(
                "identity.league_name_splits",
                "Each league club name maps to one canonical team row.",
                evidence={"teams_in_several_competitions": len(multi_competition)},
            )
        )
    if target_pending:
        checks.append(
            warning(
                "identity.unresolved_target_teams",
                "A pending or conflicting mapping mentions a team that also appears in a domestic league.",
                affected_count=len(target_pending),
                record_ids=[row["review_id"] for row in target_pending[:15]],
                evidence={"reviews": target_pending[:20]},
                recommended_action="Resolve TeamMappingReview manually. This audit does not merge teams.",
            )
        )
    elif pending:
        checks.append(
            warning(
                "identity.unresolved_mappings",
                "Team mapping reviews are still pending or in conflict, and none of them match a domestic-league team by candidate id or exact name.",
                affected_count=len(pending),
                record_ids=[row["review_id"] for row in pending[:15]],
                evidence={"review_counts": reviews},
                recommended_action="Review the pending rows before using those provider ids as cross-competition context.",
                severity="minor",
            )
        )
    else:
        checks.append(passed("identity.unresolved_mappings", "There are no pending or conflicting team mapping reviews.", evidence={"review_counts": reviews}))
    if duplicate_names:
        checks.append(
            warning(
                "identity.duplicate_names",
                "More than one team row shares a normalized name and country. They were not merged.",
                affected_count=len(duplicate_names),
                record_ids=sample_ids([team_id for row in duplicate_names for team_id in row["team_ids"]]),
                evidence={
            "groups": duplicate_names,
            "domestic_league_matches": _duplicate_league_matches(engine),
            "resolution": "Name similarity alone is not a merge. These groups were left as separate team rows.",
        },
                recommended_action="Treat similar names as a review queue. Automatic merging is unsafe.",
                severity="minor",
            )
        )
    else:
        checks.append(passed("identity.duplicate_names", "No canonical team name is repeated inside the same country."))
    arsenal = [row for row in multi_competition if row["team_name"] == "Arsenal"]
    checks.append(
        passed(
            "identity.cross_competition_sample",
            "Teams that appear in more than one competition keep a single canonical id in this extract.",
            evidence={
                "teams": len(multi_competition),
                "arsenal": [
                    {"team_id": row["team_id"], "competitions": list(row["competition_names"])} for row in arsenal
                ],
            },
        )
        if not split_clubs
        else warning(
            "identity.cross_competition_sample",
            "Cross-competition identity is not reliable while league club names are split across team rows.",
            affected_count=len(split_clubs),
            recommended_action="Resolve the split league teams before using cup context.",
        )
    )
    return checks


def _duplicate_league_matches(engine: Engine) -> int:
    value = scalar(
        engine,
        """
        WITH duplicate_teams AS (
          SELECT id
          FROM "Team"
          WHERE (lower(name), COALESCE(country, '')) IN (
            SELECT lower(name), COALESCE(country, '')
            FROM "Team"
            GROUP BY 1, 2
            HAVING COUNT(*) > 1
          )
        )
        SELECT COUNT(*)
        FROM "Match" m
        JOIN "Season" s ON s.id = m."seasonId"
        JOIN "Competition" c ON c.id = s."competitionId"
        WHERE c.category::text = 'DOMESTIC_LEAGUE'
          AND (m."homeTeamId" IN (SELECT id FROM duplicate_teams) OR m."awayTeamId" IN (SELECT id FROM duplicate_teams))
        """,
    )
    return int(value)


def _group_issues(rows: list[dict[str, Any]], key: str) -> dict[str, int]:
    grouped: dict[str, int] = {}
    for row in rows:
        grouped[str(row["issue"])] = grouped.get(str(row["issue"]), 0) + 1
    grouped["rows"] = len({row[key] for row in rows}) if rows else 0
    return grouped
