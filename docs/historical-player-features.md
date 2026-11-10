# Historical player features

This note plans point-in-time player features. It does not authorize a provider call, and it does not make a reconstructed snapshot eligible for production training.

## What is already stored

Premier League 2026/2027 has six immutable `max_time` responses under `services/ml/artifacts/player_data/experiments/max-time/`. Snapshot A is 1 October 2026, snapshot B is 1 November 2026, and snapshot C is the stored current observation from 9 November 2026. The post-execution page list is empty. Those files stay reconstructed and unverified. Their season id is `17146`, so they are not a cache hit for an earlier season.

Premier League 2022/2023 is season id `7704` in both the database and `data/footystats/season-discovery.json`. The stored fixture window runs from 5 August 2022 through 28 May 2023, with 380 finished matches. 1 October 2022 and 1 March 2023 sit inside that window.

Two page-1 responses for that season are stored under `services/ml/artifacts/player_data/experiments/max-time-2022-2023/`. Snapshot A is 1 October 2022 (`max_time=1664582400`) and snapshot B is 1 March 2023 (`max_time=1677628800`). The inventory checks those cutoffs. It does not apply the 2026/2027 constants, and a file from season `17146` is not a cache hit. Both files stay `RECONSTRUCTED_HISTORICAL_SNAPSHOT` with semantics `UNVERIFIED`. The provider body does not include a publication time.

The same season has no `PlayerMatchStatistics` rows, no dated player memberships, and no player-season rows. Its 380 raw match payloads have no lineup, bench, appearance, minutes, goal, assist, or substitution field. A fixture kickoff is not a player appearance. A current club is not historical membership.

## Three clocks

| Kind of row | What it supports | Production training |
| --- | --- | --- |
| Reconstructed historical data | A `max_time` response with no provider publication time | No |
| Chronologically validated historical data | Complete pages that pass the ordering checks. This is a research label only | No |
| Contemporaneously observed data | A provider publication time strictly before the cutoff | Only under the existing cutoff rule |

No command fabricates `publishedAt`. A reconstructed snapshot does not become a contemporaneous observation because its totals moved or because `last_match_timestamp` is before the cutoff. Prospective predictions stay immutable.

The research directory `services/ml/artifacts/player_data/research/premier-league-2022-2023` is a proposal. It has not been created, and the training pipeline does not read it.

## Acquisition

The project covers five leagues and ten completed seasons, 2016/2017 through 2025/2026. Figures that reuse the observed Premier League 2026/2027 page count of 3, or the observed Premier League 2022/2023 match count of 380, are illustrations. They are not an authorization.

| Approach | Illustrated successful requests | What it buys | Main risk |
| --- | --- | --- | --- |
| A. `max_time` league-players snapshots, two cutoffs | 300, or 5,700 at one snapshot per matchweek | Bulk season totals at chosen instants. About 114 MB at the measured page size for the two-cutoff grid | Unknown `max_page`, no publication time, and one end-of-season total is not a pre-match feature |
| B. One request per match, or per player per fixture | 19,000 illustrated match requests. About 9.5 million if each player is requested for each fixture | Player appearances, if a bulk match endpoint exists | The match-detail path is unverified, and the stored match payloads do not contain the fields |
| C. Hybrid | 2 for the next page-1 experiment. HTTP ceiling 4, including one retry | Stored fixtures for the kickoff window, cached 2026/2027 responses left untouched, and two new page-1 bodies before any wider grid | Page 1 is not the season population until the pager is stored |

Completed historical responses are cached by checksum and are not refreshed. A provider correction needs a new explicit budget and a new file. Current-season observations keep their existing import cadence. The rejected pattern is one request per player per fixture.

Strategy C is the practical next step. The page-1 pair is now stored. Strategy A remains the bulk source only if a later, separately authorized page set still shows that `max_time` changes historical totals. Strategy B waits until a match-detail path is confirmed and still must not be priced per player per fixture.

## Premier League 2022/2023 dry run

```text
pnpm data:players:max-time -- --season 2022/2023 --cutoff-a 2022-10-01T00:00:00.000Z --cutoff-b 2023-03-01T00:00:00.000Z
```

That command sends no provider request. It revalidates the two stored page-1 files and writes `services/ml/artifacts/player_data/reports/max-time-2022-2023-plan.json`. A checksum or cutoff mismatch quarantines the file. An invalid file is not a cached page, and the command does not replace the stored bytes.

The authorized page-1 command, already used once, was:

```text
pnpm data:players:max-time -- --season 2022/2023 --cutoff-a 2022-10-01T00:00:00.000Z --cutoff-b 2023-03-01T00:00:00.000Z --execute --authorize-historical --budget 2
```

That budget was 2 successful requests and 4 HTTP attempts, including one retry on each. A larger budget is rejected before the first request. Page 1 is now stored: snapshot A reports `max_page` 3 and 526 players, snapshot B reports `max_page` 4 and 662 players, and each file contains 200 rows. The pager therefore leaves 5 later pages unauthorized: A pages 2–3 and B pages 2–4. A completion ceiling of 8 successful requests and 16 HTTP attempts is recorded and is not authorized.

## Toward player-aware XGBoost

Keep `xgboost_c` and the Elo model unchanged. On the stored page 1, 200 provider player ids match, 171 differ on at least one compared field, 5 are unchanged, and 24 are excluded because a compared value is missing. No paired cumulative total decreased. Every present `last_match_timestamp` is before its cutoff, and the latest values are 18 September 2022 and 25 February 2023. Some players with appearances have no `last_match_timestamp`, so later-match exclusion stays `PARTIAL`. The nested `detailed` object is absent. Published-before-cutoff stays `UNVERIFIED`, and historical reconstruction confidence stays `PARTIAL`.

Page 1 is not the season population, so this comparison does not justify a research table or the wider snapshot grid by itself. The missing five pages would need a new explicit budget. Production features still require a publication time strictly before kickoff. Prospective player features, if added later, come from observations collected before kickoff rather than from backdated season totals.
