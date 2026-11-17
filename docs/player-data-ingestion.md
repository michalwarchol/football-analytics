# Player data ingestion

This phase stores player identity, season statistics, and match lineups. It does not train a model and it does not add player features to prospective scoring.

No player request runs unless `config/player-ingestion.json` has `enabled` set to true and the command is `pnpm data:players:sync -- --execute`. `pnpm daily` does not call `/league-players` while `config/current-season.json` has `playerIngestion.enabled` set to false.

The player config lists five domestic leagues and eleven seasons, 2016/2017 through 2026/2027. That is the catalog. `maxCompetitions` and `maxSeasons` stay at 1, so a command without `--league` and `--season` authorizes the current season of the first configured league, Premier League 2026/2027. Passing only one of those filters is rejected while the other axis is larger than its limit, so a single flag cannot expand the run to every configured season or league. Repeat `--league` or `--season` to name more than one value. Importing all 55 combinations requires `maxCompetitions` 5 and `maxSeasons` 11 in the config, plus an explicit request budget. `maxRequests` stays 3 until that budget is raised. A season that stops before `pager.max_page` remains `PARTIAL`.

Premier League 2026/2027 already has a completed 3/3 player checkpoint. A later catalog uses a different config fingerprint. The importer still recognizes that completed pagination and does not request those pages again while `refreshCompleted` is false. `historicalSnapshots` stays false. A stored season id does not make historical player statistics safe for a pre-match feature.

## Endpoints

The client reuses the existing FootyStats authentication, interval, retry, and redaction behavior.

| Endpoint | Path | Role |
| --- | --- | --- |
| League players | `GET /league-players` | Bulk season player list. Documented query parameters are `key`, `season_id`, `page`, `max_time`, and `include=stats`. Documented page size is 200. |
| Individual player | `GET /player-stats` | One player across seasons. Disabled by default because the season endpoint is the bulk source. |
| Match details | Not called | Documentation describes lineup and bench parameters. The path and the lineup object shape were not confirmed offline, so the default config has `includeMatchDetails` false and `matchDetailsPath` null. |

`include=stats` is sent when `includeStats` is true. Whether the configured subscription returns every documented `detailed` field is `NOT_CHECKED`.

## Commands

```bash
pnpm data:players:plan
pnpm data:players:plan -- --league "La Liga" --season "2026/2027"
pnpm data:players:plan -- --league "Bundesliga" --season "2022/2023"
pnpm data:players:health
pnpm data:players:inspect
pnpm data:players:coverage
pnpm data:players:sync
pnpm data:players:sync -- --execute --league "Premier League" --season "2026/2027"
pnpm data:players:sync -- --execute --league "La Liga" --season "2026/2027"
pnpm data:players:sync -- --execute --league "Serie A" --season "2026/2027"
pnpm data:players:sync -- --execute --league "Bundesliga" --season "2026/2027"
pnpm data:players:sync -- --execute --league "Ligue 1" --season "2026/2027"
pnpm data:players:max-time
pnpm data:players:max-time -- --execute
pnpm data:players:acquisition-strategy
```

`data:players:max-time` is a separate dry-run. It does not enable `historicalSnapshots` and it does not call FootyStats unless `--execute` is present. The budget and the report are described in [player data provenance](player-data-provenance.md). `data:players:research-dataset` reads those stored responses and writes an isolated research dataset. It has no execute mode and it does not call FootyStats. See [historical player research dataset](historical-player-research-dataset.md). `data:players:acquisition-strategy` compares snapshot frequencies from the stored fixtures. It also has no execute mode. See [player acquisition strategy](player-acquisition-strategy.md).

`plan`, `health`, `inspect`, and `coverage` do not call FootyStats and do not write player rows. `sync` without `--execute` is a dry run. Extra pnpm arguments go after `--`.

`inspect` reports each normalized player-season column: total rows, non-null count, null count, completeness, zero count, minimum, maximum, and mean where the value is numeric. Zero is a measured value. `clubsWithMappedMemberships` is the count of distinct mapped team ids. Membership rows, including a second loan club, stay stored. Checkpoints with different config fingerprints are not collapsed: the completed pagination is the effective status, and earlier page-cap rows stay under `previousAttempts`.

A season is not marked `COMPLETED` when `maxPages` or `maxRequests` stops the loop before `pager.max_page`. A later run resumes at the next page. The same raw checksum does not create another observation and does not move `firstObservedAt`. A player who is absent from a later response stays stored.

## Request budget

The player total is unknown until a page is fetched, so the plan reports a minimum and a configured maximum. It does not invent a page count.

| Scope | League-player requests | Individual | Match details | Historical `max_time` |
| --- | --- | --- | --- | --- |
| One league-season at `maxPages` 1 | minimum 1, maximum 1 | 0 | 0 | 0 |
| Five current leagues at one page each | minimum 5 | 0 | 0 | 0 |
| Five leagues, 2016/2017–2025/2026, one page each | minimum 50 | 0 | 0 | 0 until semantics are verified |

The completed Premier League 2026/2027 import used three pages for 533 players. The committed `maxPages` and `maxRequests` are 4, so one scoped import can also cover a fourth page when a pager reports one. Another league can still need a different page count. The plan therefore reports a minimum of one request per selected season and a maximum of `maxPages` per selected season until the provider returns `pager.max_page`. Raise both limits explicitly before authorizing a larger batch. The committed values do not assume that four pages finish every league.

## Identity

A FootyStats player id becomes one internal `Player` and one `ProviderEntityMapping`. The same normalized name with another provider id stays a different player and creates a `PlayerIdentityReview` with status `AMBIGUOUS`. `club_team_id` is a membership of kind `UNKNOWN`. `club_team_2_id` other than `-1` is kind `LOAN`. An unmapped club id is `UNRESOLVED` and does not create a team. Membership dates stay null.

## Statistics and lineups

Normalized season columns are limited to fields whose reviewed description refers to the player. Missing numbers stay null. Negative provider numbers stay in `RawProviderRecord` and are not copied into the statistic columns. `expectedGoals`, shot counts, interceptions, save percentage, and goals prevented stay null because those field names or meanings were not confirmed.

Lineup parsing accepts `lineups` and `bench` objects with `team_a` / `team_b` or `home` / `away` arrays of objects that contain `player_id`. A completed match is `HISTORICAL_LINEUP`. `PREDICTED_LINEUP` is used only when the payload says the lineup is predicted. `CONFIRMED_LINEUP` requires a caller-supplied publication time before kickoff. The publication time is never copied from `fetchedAt`. A bench row without minutes stays null.

## Current season

`includePlayerStatistics` on the match sync remains false and still does not call `/league-players`. The separate player command is the supported path. `pnpm daily` reads `playerIngestion.enabled`. While that flag is false, the match sync reports `providerRequests: 0` for players. Turning both flags on adds league-player requests to that run, bounded by `maxRequests` and `maxPages`, and only for the current season in the player config. Do not enable it until the one-page import has been reviewed.
