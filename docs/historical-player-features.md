# Historical player features

This note plans point-in-time player features. It does not authorize a provider call, and it does not make a reconstructed snapshot eligible for production training.

## What is already stored

Premier League 2026/2027 has six immutable `max_time` responses under `services/ml/artifacts/player_data/experiments/max-time/`. Snapshot A is 1 October 2026, snapshot B is 1 November 2026, and snapshot C is the stored current observation from 9 November 2026. The post-execution page list is empty. Those files stay reconstructed and unverified. Their season id is `17146`, so they are not a cache hit for an earlier season.

Premier League 2022/2023 is season id `7704` in both the database and `data/footystats/season-discovery.json`. The stored fixture window runs from 5 August 2022 through 28 May 2023, with 380 finished matches. 1 October 2022 and 1 March 2023 sit inside that window.

Seven responses for that season are stored under `services/ml/artifacts/player_data/experiments/max-time-2022-2023/`. Snapshot A is 1 October 2022 (`max_time=1664582400`, pages 1–3, 526 players). Snapshot B is 1 March 2023 (`max_time=1677628800`, pages 1–4, 662 players). The inventory checks those cutoffs. It does not apply the 2026/2027 constants, and a file from season `17146` is not a cache hit. Every file stays `RECONSTRUCTED_HISTORICAL_SNAPSHOT` with semantics `UNVERIFIED`. The provider body does not include a publication time.

The same season has no `PlayerMatchStatistics` rows, no dated player memberships, and no player-season rows. Its 380 raw match payloads have no lineup, bench, appearance, minutes, goal, assist, or substitution field. A fixture kickoff is not a player appearance. A current club is not historical membership.

## Three clocks

| Kind of row | What it supports | Production training |
| --- | --- | --- |
| Reconstructed historical data | A `max_time` response with no provider publication time | No |
| Chronologically validated historical data | Complete pages that pass the ordering checks. This is a research label only | No |
| Contemporaneously observed data | A provider publication time strictly before the cutoff | Only under the existing cutoff rule |

No command fabricates `publishedAt`. A reconstructed snapshot does not become a contemporaneous observation because its totals moved or because `last_match_timestamp` is before the cutoff. Prospective predictions stay immutable.

The research directory `services/ml/artifacts/player_data/research/` is produced by the offline builder described in [historical player research dataset](historical-player-research-dataset.md). The training pipeline does not read it.

## Acquisition

The project covers five leagues and ten completed seasons, 2016/2017 through 2025/2026. Figures that reuse the observed Premier League 2026/2027 page count of 3, or the observed Premier League 2022/2023 match count of 380, are illustrations. They are not an authorization.

| Approach | Illustrated successful requests | What it buys | Main risk |
| --- | --- | --- | --- |
| A. `max_time` league-players snapshots, two cutoffs | 300, or 5,700 at one snapshot per matchweek | Bulk season totals at chosen instants. About 114 MB at the measured page size for the two-cutoff grid | Unknown `max_page`, no publication time, and one end-of-season total is not a pre-match feature |
| B. One request per match, or per player per fixture | 19,000 illustrated match requests. About 9.5 million if each player is requested for each fixture | Player appearances, if a bulk match endpoint exists | The match-detail path is unverified, and the stored match payloads do not contain the fields |
| C. Hybrid | 2 for the next page-1 experiment. HTTP ceiling 4, including one retry | Stored fixtures for the kickoff window, cached 2026/2027 responses left untouched, and two new page-1 bodies before any wider grid | Page 1 is not the season population until the pager is stored |

Completed historical responses are cached by checksum and are not refreshed. A provider correction needs a new explicit budget and a new file. Current-season observations keep their existing import cadence. The rejected pattern is one request per player per fixture.

Strategy C was the practical next step, and its Premier League 2022/2023 page set is now stored. The comparison shows that `max_time` changes both the population and the cumulative totals. Strategy A remains a bulk source only under a separate authorization. Strategy B waits until a match-detail path is confirmed and still must not be priced per player per fixture.

## Premier League 2022/2023 dry run

```text
pnpm data:players:max-time -- --season 2022/2023 --cutoff-a 2022-10-01T00:00:00.000Z --cutoff-b 2023-03-01T00:00:00.000Z
```

That command sends no provider request. It revalidates the seven stored files and writes `services/ml/artifacts/player_data/reports/max-time-2022-2023-plan.json`. A checksum or cutoff mismatch quarantines the file. An invalid file is not a cached page, and the command does not replace the stored bytes.

The authorized page-1 command, already used once, was:

```text
pnpm data:players:max-time -- --season 2022/2023 --cutoff-a 2022-10-01T00:00:00.000Z --cutoff-b 2023-03-01T00:00:00.000Z --execute --authorize-historical --budget 2
```

That budget was 2 successful requests and 4 HTTP attempts, including one retry on each. A larger budget is rejected before the first request. Page 1 reported `max_page` 3 and 526 players for snapshot A, and `max_page` 4 and 662 players for snapshot B.

The later pages were then fetched with an authorized budget of 5 successful requests. That budget is checked against the pages missing before any request. After the inventory is reloaded, the same run records how many requests and HTTP attempts were actually used and how many pages remain. A finished run is not failed because the original budget of 5 differs from a remaining requirement of 0. A new command is still refused when its budget does not equal the pages missing at the start. The ceiling of 8 successful requests and 16 HTTP attempts is not a standing grant.

The completed cache is seven files. Snapshot A has pages 1–3 and 526 players. Snapshot B has pages 1–4 and 662 players. The read-only completion command is:

```text
pnpm data:players:max-time -- --season 2022/2023 --cutoff-a 2022-10-01T00:00:00.000Z --cutoff-b 2023-03-01T00:00:00.000Z --complete-pages --budget 0
```

It reports `dryRun: true`, `providerRequests: 0`, `httpRequests: 0`, seven cached responses, `missingPages: 0`, `newSuccessfulRequestsRequired: 0`, experiment pagination `COMPLETE`, and `executionBlocked: false`. A valid cached page is not requested again. If a checksum fails, that file is not a cached page and the plan stays blocked.

## Completed 2022/2023 comparison

File validation of the seven responses passed: each payload checksum matches the file name, the season id is `7704`, and both cutoffs and `max_time` values match the request. There are no duplicate provider player ids inside either snapshot. No paired cumulative total decreased, and no stored `last_match_timestamp` is after its cutoff.

The file populations are 526 and 662. All 526 snapshot A players also appear in snapshot B. 136 players appear only in snapshot B. Of the 526 shared players, 436 changed at least one compared field, 12 were unchanged, and 78 were excluded because a compared value is missing. The field changes are appearances 430, minutes played 428, home minutes 413, away minutes 418, clean sheets 393, goals conceded 402, last match 309, yellow cards 276, goals 164, assists 155, red cards 13, and club assignment 11.

`last_match_timestamp` is missing on 194 rows in snapshot A and 210 rows in snapshot B, including 80 and 76 players who have appearances. Later-match exclusion therefore stays `PARTIAL`. Published-before-cutoff stays `UNVERIFIED`. Independent player-match verification stays `UNVERIFIED`: the season still has no player-match rows and no dated memberships. Historical reconstruction confidence stays `PARTIAL`. These rows are not eligible for production training.

The 11 club changes are all from provider club id `0` to a later club id. Loan id `-1` is absent on both sides. Snapshot A shows 0 appearances and `last_match_timestamp` 0 for every one of them. No dated external record was supplied, so none is a verified transfer. Nine further shared players have a club or loan id on only one snapshot; those stay missing observations.

| Provider player id | Club id at 1 Oct 2022 | Club id at 1 Mar 2023 | Appearances at the later cutoff | Later last-match timestamp |
| --- | --- | --- | --- | --- |
| 1020 | 0 | 152 | 12 | 2022-11-06T12:00:00Z |
| 123447 | 0 | 144 | 0 | missing |
| 198084 | 0 | 162 | 0 | missing |
| 3299 | 0 | 162 | 2 | missing |
| 3318 | 0 | 162 | 2 | 2023-01-15T14:00:00Z |
| 4168 | 0 | 223 | 12 | 2023-01-04T20:00:00Z |
| 4199 | 0 | 143 | 4 | 2023-02-11T15:00:00Z |
| 4896 | 0 | 152 | 0 | missing |
| 671131 | 0 | 143 | 0 | missing |
| 680594 | 0 | 218 | 0 | missing |
| 792256 | 0 | 218 | 0 | missing |

Appearances, minutes, goals, assists, yellow cards, red cards, clean sheets, and goals conceded are present on every loaded row. `lastMatchAt` is not. None of these fields has a publication time or player-match evidence, and a club id on the row is not dated membership. They are not production features.

## Toward player-aware XGBoost

Keep `xgboost_c` and the Elo model unchanged. The completed pages show that `max_time` changes the returned population and many cumulative totals, and they still do not show when the provider published those totals. Production features require a publication time strictly before kickoff. Prospective player features, if added later, come from observations collected before kickoff rather than from these reconstructed season totals.

The offline research dataset for the stored pages is built with `pnpm data:players:research-dataset`. It keeps the raw responses immutable, stores one row per provider player and cutoff, and does not read or write `PlayerSeasonStatistics`, prospective predictions, or either model. A valid research file is not training data. See [historical player research dataset](historical-player-research-dataset.md).

`pnpm data:players:acquisition-strategy` then prices later snapshot grids from the stored fixtures. The recommended historical grid is one snapshot before each matchday, and the smallest research pilot is Premier League 2021/2022 through 2023/2024. The catalog of squad-distribution features is described there and is not activated. See [player acquisition strategy](player-acquisition-strategy.md).

`pnpm data:players:features` now calculates the first six squad features from the stored research rows. Strict rows stay null. Exploratory rows are labeled as reconstructed diagnostics and are not training data. See [player feature engineering](player-feature-engineering.md).
