# Historical data integrity

This document is the contract for future training datasets. It describes timestamps, provenance, provider statistics, team identity, odds, and leakage. Phase 1.1 does not train a model.

## Timestamps

These fields are not substitutes for each other.

| Field | Question it answers | When it is null |
| --- | --- | --- |
| `TeamStatisticsSnapshot.asOf` | What moment do the numbers describe? | Never. This is the described state, not proof that anyone had published it. |
| `TeamStatisticsSnapshot.periodStart` / `periodEnd` | What window do the numbers cover? | The source did not provide the window. Do not copy `asOf` into either column. |
| `TeamStatisticsSnapshot.publishedAt` | When did the source publish the numbers? | The publication time is unknown. Leave it null. |
| `TeamStatisticsSnapshot.fetchedAt` | When did this application first store the snapshot? | Never for a stored row. It is the first insert, not a later refetch. |
| `TeamStatisticsSnapshot.availability` | Can a dataset builder prove the numbers were knowable at a historical cutoff? | The column itself is not null. `UNKNOWN` means the proof is missing. |
| `OddsSnapshot.capturedAt` | When was the price observed? | Never. If `timingKnown` is false, this is when this application first stored the price. |
| `OddsSnapshot.timingKnown` | Did the provider supply that capture time? | The column is boolean. False means the capture time is not a historical observation. |
| `Match.kickoffTime` | When does the match start? | Never. Read it together with `kickoffPrecision`. |
| `RawProviderRecord.fetchedAt` | When was this payload retrieved? | Never. |
| `RawProviderRecord.sourceUpdatedAt` | When did the provider say the payload was updated? | The payload did not include it. |

Existing FootyStats team snapshots were backfilled with `fetchedAt = createdAt`, `publishedAt` null, and `availability = UNKNOWN`. That does not invent a publication time. `createdAt` is when this application stored the row.

`PUBLISHED` is allowed only when `publishedAt` is a timestamp the source actually supplied. A later import may fill a null `publishedAt` when the new payload contains one and the statistics still match. It must not replace statistics, `asOf`, or `fetchedAt`.

`RECONSTRUCTED` means the numbers were built after the fact, for example a season table computed once the season had finished, or a rating replayed from later results. Those rows are stored so the calculation can be audited. They were not necessarily available at `asOf`.

## What a dataset builder must do

Before a feature row for match `M` with cutoff `C`:

1. Require `M.kickoffPrecision = INSTANT` when `C` is `M.kickoffTime`. `DATE_ONLY` is midnight UTC and is only a date. `CLOCK_WITHOUT_ZONE` is the provider clock stored with a zero offset because no zone was supplied. `services/ml` `rows_with_verified_kickoff` is false for both, and false when the precision column is absent.
2. Include a team snapshot only when `availability = PUBLISHED`, `publishedAt < C`, and `asOf < C`. `team_snapshot_usable_before_cutoff` implements that rule. `UNKNOWN` and `RECONSTRUCTED` are excluded even if `asOf` is earlier than `C`.
3. Include an odds row only when `timingKnown` is true and `capturedAt < C`. `odds_usable_before_cutoff` implements that rule. A false `timingKnown` stays excluded. The line and period stay in the feature key so over 1.5 and over 2.5 are not one feature.
4. Include availability only when `observedAt < C`.
5. Do not use `MatchStatistics` or `PlayerMatchStatistics` of match `M` as inputs for predicting `M`. They can be targets, or inputs derived from earlier matches.
6. Do not fill a missing statistic with zero.
7. Do not use a final-season total as if it had been known before each match.

The same rules are in `apps/api/src/ingestion/point-in-time.ts` and `services/ml/src/football_analytics_ml/dataset/validation.py`.

## Provider statistics

`MatchStatistics` and `PlayerMatchStatistics` include `dataSourceId`. The unique keys are `(match, team, source)` and `(player, match, source)`. FootyStats xG, StatsBomb xG, and Sportmonks xG for one team in one match are three rows. A later import from the same source may correct that source's row. It does not update another source's row.

The team on a statistics row must be the match's home or away team. The database trigger `enforce_statistics_team_participates` rejects any other team. Shots on target cannot exceed shots when both values are present. Missing values stay null.

Existing match statistics were attributed to the single provider mapping already stored for that match. Rows that could not be attributed, or that had two provider mappings, abort the migration instead of guessing a source.

## Match identity

A match's internal UUID is the canonical id. `ProviderEntityMapping` stores the provider's match id. Reimporting that provider id updates the same row when the kickoff changes.

The database unique key is `(season, home team, away team)`. Kickoff is not part of it, so a reschedule cannot insert a second match. A verified `INSTANT` kickoff is not replaced by a later `DATE_ONLY` or `CLOCK_WITHOUT_ZONE` value.

CSV identity also excludes the kickoff date. A corrected file with a new date maps to the same match. Two rows for the same home and away teams in one file are a duplicate, not two fixtures.

This key cannot represent two matches with the same home team, away team, and season, such as a cup replay. Two-legged ties that swap home and away are distinct. Adding a fixture slot later is the way to store replays. The migration aborts if any stored season already has two rows for the same pair, rather than collapsing them.

## Team identity

Canonical team ids are internal UUIDs. A provider team id lives in `ProviderEntityMapping` and is unique per source and entity type. Ingestion creates a team when the provider id is new. It does not merge teams because their names are similar.

`resolveTeamMapping` is the manual step:

- `inspect` returns an exact normalized name match and writes nothing. Country and category exclude a candidate when both sides have a value and they differ. One match is a suggestion. Several matches are ambiguous.
- `link` attaches the provider id to an existing UUID. If that provider id already points at another team, the result is a conflict and the old mapping stays.
- `create` inserts a new team and does not reuse a similar name.

`Team.category` stays null until a source or an operator supplies `SENIOR`, `YOUTH`, `WOMEN`, `NATIONAL`, or `OTHER`. The Premier League clubs already stored were not backfilled as `SENIOR`.

The command is `pnpm data:resolve:team`.

## Odds

An odds identity is bookmaker, market, period, line, selection, capture time, source, and match. `line` is null when the market has no line. Null lines are equal in the unique index, so two full-time 1X2 prices cannot hide behind a null. Over 1.5, over 2.5, and under 2.5 are different rows. `providerMarketId` keeps the source field and is not part of the identity.

`timingKnown = false` still means the provider did not supply a capture time. Those rows remain in the table and remain excluded from point-in-time backtests.

Decimal odds must be greater than 1. A FootyStats `0` is an empty sentinel and is omitted. Any other price at or below 1 is an `invalid_odds` issue and is not stored.

## Raw payloads

`RawProviderRecord.category` is separate from `ProviderEntityType`. A payload can be `STATISTICS`, `ODDS`, `AVAILABILITY`, or `OTHER` without a mapping row. Idempotency is still `(source, category, external id, checksum)`. A changed payload inserts a new row. An unchanged checksum does not.

## Training datasets

`services/ml` builds one row per eligible match. `home_goals`, `away_goals`, and `match_result` are targets, not features. `validate_match_frame` still rejects duplicate match ids, a match with the same home and away team, and negative scores. It does not impute missing goals.

The builder uses one configured statistics provider. It does not average FootyStats xG with another provider's xG. Published team snapshots enter only through `team_snapshot_usable_before_cutoff`. Odds enter only through `odds_usable_before_cutoff`; the current builder does not emit odds columns because the demonstration prices have `timingKnown = false`.

Finished scores and match statistics from earlier matches are treated as available at kickoff plus a configured delay. That delay is a modeling assumption written into the dataset metadata. It is not a publication time. Details and the generate command are in [feature engineering](feature-engineering.md) and [historical datasets](historical-datasets.md).

The stored FootyStats demonstration odds and pre-match points-per-game snapshots remain historical records with unverified timing. They are inputs for auditing the import. The points-per-game feature columns stay null until a snapshot is `PUBLISHED` with `publishedAt` and `asOf` before the cutoff.
