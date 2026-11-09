# Database

PostgreSQL is the system of record. Prisma 7 owns the schema in `packages/database/prisma/schema.prisma`. The connection string lives in `prisma.config.ts`, and the runtime client uses `@prisma/adapter-pg`.

Internal keys are UUIDs. Provider identifiers are stored only in `ProviderEntityMapping` and `RawProviderRecord`.

## Entities

```text
DataSource
  ├── ProviderEntityMapping ──► Competition | Season | Team | Player | Match
  ├── RawProviderRecord          (separate category: match, statistics, odds, availability, other)
  ├── DataIngestionRun
  ├── HistoricalImportCheckpoint ── HistoricalImportAttempt
  ├── OddsSnapshot
  ├── TeamStatisticsSnapshot
  ├── PlayerAvailability
  ├── MatchStatistics
  └── PlayerMatchStatistics

Competition ── Season ── Match ── MatchStatistics
                 │          └── PlayerMatchStatistics
                 └── TeamStatisticsSnapshot

Team ── home and away matches
Player ── match statistics, availability, memberships, season statistics, snapshots, and observations
```

A match requires two different teams. That rule, non-negative scores, statistic ranges, shots on target not above shots, decimal odds above 1, and exactly one mapping target are SQL checks. A trigger rejects match or player statistics whose team is not the home or away side.

`KickoffPrecision` other than `INSTANT` is not a verified UTC kickoff. See [historical data integrity](historical-data-integrity.md).

## Uniqueness

| Record | Rule |
| --- | --- |
| Data source | `identifier` |
| Competition | name, country, and type |
| Season | competition and name |
| Match | season, home team, away team, and fixture key. League rows use an empty fixture key. A cup replay uses the provider match id |
| Match statistics | match, team, and data source |
| Player match statistics | player, match, and data source |
| Team snapshot | team, season, source, and `asOf` |
| Odds snapshot | match, source, bookmaker, market, period, selection, capture time, and line. Null lines are equal (`NULLS NOT DISTINCT`) |
| Provider mapping | source, entity type, and external id |
| Raw payload | source, category, external id, and checksum |
| Availability | player, team, source, status, effective start, and observed time |
| Import checkpoint | source, competition key, provider season id, category, and configuration fingerprint |
| Import attempt | one row per try, kept after a later resume |

The odds unique index is created in SQL because a Prisma `@@unique` would treat two null lines as different prices. Do not drop `OddsSnapshot_market_identity_key`.

A league match keeps an empty `fixtureKey`, so a reschedule still updates the same row. A cup match stores the provider match id in `fixtureKey`, so a replay between the same home and away teams is a separate row. `scoreSemantics` says whether `homeGoals` and `awayGoals` are the regulation score. `UNKNOWN` leaves those columns null and keeps the provider total in `reportedHomeGoals` and `reportedAwayGoals`.

Re-importing the same payload does not create another match, team, or season. Odds and team snapshots are insert-only. If a later payload disagrees with an existing snapshot, the old snapshot stays and the run records `snapshot_conflict`.

Nullable statistics stay null. The migration rejects negative counts and possession outside 0–100, so an importer must drop an invalid number instead of coercing it.

## Point-in-time queries

Before building a feature row for match `M` at cutoff `C`:

```sql
-- Team state that was published before the cutoff. asOf alone is not enough.
SELECT * FROM "TeamStatisticsSnapshot"
WHERE "teamId" = $team
  AND "availability" = 'PUBLISHED'
  AND "publishedAt" < $cutoff
  AND "asOf" < $cutoff;

-- Prices whose capture time was supplied by the source.
SELECT * FROM "OddsSnapshot"
WHERE "matchId" = $match
  AND "timingKnown" = true
  AND "capturedAt" < $cutoff;

-- Availability that was already known.
SELECT * FROM "PlayerAvailability"
WHERE "playerId" = $player AND "observedAt" < $cutoff;
```

Use a kickoff as `$cutoff` only when `Match.kickoffPrecision` is `INSTANT`. Do not join `MatchStatistics` for match `M` into the feature vector for match `M`. `UNKNOWN` and `RECONSTRUCTED` snapshots stay in the table and stay out of that query.

## Prospective ledger

`MatchObservation` is append-only. `publishedAt` stays null when the provider did not send a publication time. `ProspectivePrediction` stores one pre-match probability vector. A trigger rejects changes to those probabilities and to the creation time, cutoff, and feature snapshot. The same match can have one row per deployed model version. `provenance.prediction_role` is `PRIMARY` or `SHADOW` and is written with the row. `ProspectiveOutcome` holds the later result used for evaluation. `DeployedModel` is one frozen artifact version. Details are in [prospective predictions](prospective-predictions.md).
