# Historical data acquisition

This phase prepares FootyStats imports for several leagues and seasons. It does not train a model, place a bet, or buy a subscription.

The public demonstration key can list leagues. It cannot download the historical seasons below. Those requests wait for `FOOTYSTATS_API_KEY` and an explicit `--execute`.

## Configure an import

`config/historical-import.json` is the selection. The default file asks for:

- Premier League (England)
- La Liga (Spain)
- Serie A (Italy)
- Bundesliga (Germany)
- Ligue 1 (France)
- seasons `2016/2017` through `2025/2026`
- match statistics, team snapshots, and odds
- no player statistics
- `dryRun: true`

Country is required when a league name is shared. `Serie A`, `Bundesliga`, and `Ligue 1` each exist in more than one country in the provider catalogue. A name without a country is reported as ambiguous and is not imported.

`batchSize` is `max_per_page` for `/league-matches` and must be from 1 to 1000. `maxConcurrency` defaults to 1. `minIntervalMs` defaults to 350. `maxRetries` defaults to 3.

The command line is stricter than the file. Omitting `--execute` is always a dry run, even if the file says `"dryRun": false`.

## Discover seasons

```bash
pnpm data:footystats:discover
```

The command calls the documented `GET /league-list` endpoint. It uses `FOOTYSTATS_API_KEY` when that variable is set, and otherwise the provider's documented example key. It writes `data/footystats/season-discovery.json`.

Each stored season id is copied from `season.id`. The id is not calculated from a neighbouring season. `season.year` values such as `20182019` are shown as `2018/2019`. A four-digit year stays a calendar season. A year that is neither form is kept as unavailable and its id is dropped, because attaching that id to a guessed name would be wrong.

`league-list` does not publish a separate competition id. The manifest records `providerCompetitionId: null`. The application key `England::Premier League` is only the local mapping key built from the provider's `country` and `league_name`. It is never sent as `season_id`.

A requested season that is absent from the response is `UNAVAILABLE`. A season outside `startSeason`/`endSeason` is `OUT_OF_RANGE`. If the key is rejected, the command stops and does not write a made-up catalogue.

The ongoing `2026/2027` season can appear in discovery. The default import range stops at `2025/2026`. Dataset holdouts also refuse to treat `2026/2027` as a finished evaluation season before 1 July 2027. That July date is a scheduling assumption, not a provider status.

## Inspect the request estimate

```bash
pnpm data:footystats:plan
```

The plan reads the manifest and the checkpoint table. It does not call `/league-matches`.

Each remaining season counts as one `/league-matches` request. That estimate assumes `batchSize` of 1000 is enough for one league season. The provider does not say how many pages exist until it answers. If `pager.max_page` is greater than 1, the import fetches the rest and the estimate was low. Retries are not included. Discovery's `/league-list` call is separate and is not added to this number.

On 1 November 2026 the public league list contained every configured season from `2016/2017` through `2025/2026` for the five leagues above: 50 season requests, plus the one discovery request already made. Re-run `plan` before a purchase. The live manifest is the source of the number.

Filter a plan without editing the file:

```bash
pnpm data:footystats:plan -- --competition "Premier League" --season 2018/2019
```

## Execute an import

```bash
pnpm data:footystats:backfill -- --dry-run
pnpm data:footystats:backfill -- --competition "Premier League" --season 2018/2019 --execute
```

`--execute` requires `FOOTYSTATS_API_KEY`. The example key is refused for backfill. The command prints the estimate, then downloads. A season whose checkpoints are `COMPLETED` for this configuration is not requested again.

Ctrl+C marks the current season partial when persistence has not been validated and leaves later seasons pending. Run the same command again to resume. A failed season is retried. An HTTP 429 or an authentication error stops the batch so the rest of the catalogue is not hammered.

Player statistics stay off inside the match backfill. Setting `includePlayerStatistics` to true still fails before any `/league-players` request. The player importer is `pnpm data:players:plan` and, only after `enabled` is true, `pnpm data:players:sync -- --execute`.

## What one season download stores

`/league-matches` is the bulk payload. From that response the existing normalizer stores:

- the match, including a changed kickoff on the same provider match id
- match statistics, with missing xG left null
- team snapshots whose publication time is unknown
- odds whose capture time is unknown

Raw payloads stay in `RawProviderRecord`. A repeated payload does not insert a second match, odds row, or snapshot.

## Regenerate datasets

After the rows are in PostgreSQL:

```bash
pnpm ml:dataset:build -- --competition "Premier League" --season 2018/2019
pnpm ml:dataset:build:historical -- \
  --competition "Premier League" --country England \
  --competition "La Liga" --country Spain
```

The historical command loads every stored season of the named competitions and can label a subset with repeated `--season`. `--per-season` also writes one directory per labeled season. `--holdout-complete-seasons 1` writes `season_split.json` and does not fit a model. See [historical datasets](historical-datasets.md).

## Point-in-time rules that stay in force

- A kickoff is a cutoff only when `kickoffPrecision` is `INSTANT`.
- Finished scores and match statistics from earlier matches use the configured availability delay. The default is 3 hours. That delay is an assumption, not a publication time.
- Team snapshots enter features only when `availability` is `PUBLISHED` and both `publishedAt` and `asOf` are before the cutoff.
- Odds enter features only when `timingKnown` is true and `capturedAt` is before the cutoff. Current FootyStats prices do not qualify.
- Elo carries across seasons when offseason regression is 0. A team with no earlier match in the selected competitions starts at 1500. That includes a promoted team. No history is invented.
- Rolling windows and rest days use earlier matches inside the selected competitions, including the previous season. The offseason gap stays in the day count. Matches from a competition that was not named are ignored.

Feature schema `1.0.0` is unchanged. Dataset version `1.1.0` adds `competition_name` and `season_name` beside the ids. Those columns are identifiers, not model inputs.

## Checklist before paying for FootyStats

1. Run `pnpm data:footystats:discover` and read `data/footystats/season-discovery.json`.
2. Confirm each target league resolved to one country and that `2016/2017` through `2025/2026` are `AVAILABLE` with non-null `providerSeasonId` values.
3. Confirm no season id was typed in by hand. The ids in the manifest came from `season.id`.
4. Run `pnpm data:footystats:plan` and record `estimatedLeagueMatchRequests`.
5. Run `pnpm data:footystats:backfill -- --dry-run` and confirm the output says no league-matches request was sent.
6. Re-run `pnpm data:ingest:footystats:demo` and confirm the match count does not grow.
7. Run `pnpm data:coverage:report` and read the limitations, especially odds capture timestamps.
8. Put the paid key only in `.env` as `FOOTYSTATS_API_KEY`. Do not commit it and do not print it.
9. Import one season first: `pnpm data:footystats:backfill -- --competition "Premier League" --season 2018/2019 --execute`.
10. Read the coverage report again. Import the next season only after that one is `COMPLETED` in the checkpoint table and the coverage status is understood.
11. If the command stops, run the same command again. Completed seasons are skipped.

Do not start the 50-season import until steps 1–10 have been read. The application will not start that import by itself.
