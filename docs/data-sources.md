# Data sources

No provider is scraped in bulk, and no paid key is required for the initial setup.

## FootyStats

- Host: `https://api.football-data-api.com`
- Documented league catalogue: `GET /league-list`
- Documented match route: `GET /league-matches`
- Documented player routes: `GET /league-players` and `GET /player-stats`. Player import is a separate dry-run command and is described in [player data ingestion](player-data-ingestion.md).
- Required query parameters for matches: `key`, `season_id`
- Pagination: `page`, `max_per_page` (the client caps a safety loop at 100 pages)
- Public demonstration key: `example`
- Documented demonstration season: Premier League 2018/2019, season id `1625`

`pnpm data:footystats:discover` calls `/league-list`. The sample response is an object with `success`, `pager`, and `data`, same envelope as league-matches. Each league has `name`, `league_name`, `country`, and `season`. Each season has `id` and `year`. There is no competition id in that payload. `year` of `20182019` is the split season `2018/2019`. A four-digit year is a calendar season. The command records those ids and does not invent the ones the response omits.

The authenticated multi-season command is `pnpm data:footystats:backfill -- --execute`. Without `--execute` it only prints a plan. It will not call `/league-matches` with the example key. Access beyond the demonstration season requires a FootyStats subscription, which this project does not purchase. The checklist is in [historical data acquisition](historical-data-acquisition.md). Paging, retries, and checkpoints are in [bulk ingestion](bulk-ingestion.md).

The live response checked while building this phase is an object with `success`, `pager`, `metadata`, and `data`. Each match includes `id`, `homeID`, `awayID`, `home_name`, `away_name`, `season`, `status`, `date_unix`, goal counts, and optional team statistics. `competition_id` on that payload is the season id, not a separate competition id. The demo command therefore records the competition as Premier League / England using the external id `premier-league`, which is our label for the documented season rather than a field returned by the API.

`date_unix` is stored as an instant with precision `INSTANT`.

Full-time prices are stored only when they are greater than 1:

| Payload fields | Market | Period | Line |
| --- | --- | --- | --- |
| `odds_ft_1`, `odds_ft_x`, `odds_ft_2` | `1x2` | `FULL_TIME` | null |
| `odds_ft_over15`, `odds_ft_over25`, and the other `odds_ft_overNN` / `odds_ft_underNN` fields | `totals` | `FULL_TIME` | `NN / 10` (so `over25` is 2.5) |
| `odds_btts_yes`, `odds_btts_no` | `btts` | `FULL_TIME` | null |

A value of 0 is the provider's empty sentinel and is not stored. Any other price at or below 1 is rejected. The payload does not name a bookmaker or a capture time, so the bookmaker is `unspecified`, `timingKnown` is false, and `capturedAt` is the time this application first observed that price. `providerMarketId` keeps the source field name. Those rows must not be used as historical pre-match odds. Over 1.5 and over 2.5 are separate rows. The demonstration database loaded before this mapping still contains only the original full-time 1X2 rows; a later import adds the totals and both-teams-to-score rows without changing the stored 1X2 prices.

Expected goals are stored on `MatchStatistics` for the FootyStats data source only when `team_a_xg` or `team_b_xg` is present and non-negative. `xGA` is the opponent's xG from the same payload. If the field is absent, the column is null. A StatsBomb or other provider xG for the same team and match is a different row.

Pre-match points-per-game fields become `TeamStatisticsSnapshot` rows with `asOf` at kickoff, `publishedAt` null, and `availability` `UNKNOWN`. The historical response does not say when those figures were published, so they are not treated as known before kickoff.

`pnpm data:ingest:footystats` reads `FOOTYSTATS_API_KEY` and does not call the API when the variable is empty. `pnpm data:footystats:backfill -- --execute` has the same requirement and also refuses the public example key.

## StatsBomb Open Data

Source: [statsbomb/open-data](https://github.com/statsbomb/open-data).

StatsBomb publishes selected competitions as JSON for research and genuine football analytics interest. Published work that uses it must credit StatsBomb. This phase reads `competitions.json` and match files only. Event, lineup, and 360 files are not imported. The match adapter can accept those files later without changing the storage of raw payloads.

`match_status` in the open data describes data availability, not the sporting status. A match with both scores is stored as `FINISHED`. Kickoff is `match_date` plus `kick_off` with precision `CLOCK_WITHOUT_ZONE`, because the file does not include a timezone. `last_updated` is stored as `sourceUpdatedAt`.

`pnpm data:ingest:statsbomb:sample` loads a small structural fixture in `apps/api/fixtures/statsbomb-sample.json`. It is not a copy of the open-data repository. `pnpm data:ingest:statsbomb -- --remote` reads the published competitions file, and optionally one match file when `--competition-id` and `--season-id` are set.

## Football-Data.co.uk and manual CSV

The CSV importer reads a local file and a JSON column mapping. It does not download football-data.co.uk. Column names are not assumed to be stable. Dates without a time are stored as `DATE_ONLY` at `00:00:00Z`. Two-digit years use a 1950–2049 window only for the `DMY` and `MDY` parsers (`93` becomes 1993, `18` becomes 2018).

## API-Football

The identifier `api-football` is seeded so later work can attach a client. No requests are made.

## Team identity

Ingestion does not merge two provider team ids because the names look similar. `pnpm data:resolve:team` inspects or records an explicit link:

```bash
pnpm data:resolve:team -- --source statsbomb --external-id 1 --name Arsenal --country England
pnpm data:resolve:team -- --source statsbomb --external-id 1 --name Arsenal --link TEAM_UUID
pnpm data:resolve:team -- --source statsbomb --external-id 1 --name Arsenal --create
```

`--link` keeps the existing internal team id. A provider id that is already mapped to a different team is a conflict and is not rewritten. `--create` inserts a new team even if a similar name exists.

## Provider interface

`DataProvider` names the source and which of competitions, seasons, teams, and matches it can fetch. `MatchFetchProvider` adds `fetchMatches`. File importers skip the HTTP interface and call the same persistence function after normalization.
