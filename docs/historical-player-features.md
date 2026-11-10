# Historical player features

This note plans point-in-time player features. It does not authorize a provider call, and it does not make a reconstructed snapshot eligible for production training.

## What is already stored

Premier League 2026/2027 has six immutable `max_time` responses under `services/ml/artifacts/player_data/experiments/max-time/`. Snapshot A is 1 October 2026, snapshot B is 1 November 2026, and snapshot C is the stored current observation from 9 November 2026. The post-execution page list is empty. Those files stay reconstructed and unverified. Their season id is `17146`, so they are not a cache hit for an earlier season.

Premier League 2022/2023 is season id `7704` in both the database and `data/footystats/season-discovery.json`. The stored fixture window runs from 5 August 2022 through 28 May 2023, with 380 finished matches. 1 October 2022 and 1 March 2023 sit inside that window.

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

Strategy C is the practical next step. Strategy A is the bulk source if the 2022/2023 page-1 comparison shows that `max_time` changes historical totals. Strategy B waits until a match-detail path is confirmed and still must not be priced per player per fixture.

## Premier League 2022/2023 dry run

```text
pnpm data:players:max-time -- --season 2022/2023 --cutoff-a 2022-10-01T00:00:00.000Z --cutoff-b 2023-03-01T00:00:00.000Z
```

That command sends no provider request. The plan is written to `services/ml/artifacts/player_data/reports/max-time-2022-2023-plan.json`. Future raw responses, if an operator later authorizes them, go to `services/ml/artifacts/player_data/experiments/max-time-2022-2023/`.

`max_page` is unknown until page 1 returns. The prepared authorization is therefore page 1 only:

```text
pnpm data:players:max-time -- --season 2022/2023 --cutoff-a 2022-10-01T00:00:00.000Z --cutoff-b 2023-03-01T00:00:00.000Z --execute --authorize-historical --budget 2
```

The maximum is 2 successful requests and 4 HTTP attempts, including one retry on each. A larger budget is rejected before the first request. Later pages are not included. A completion ceiling of 8 successful requests and 16 HTTP attempts is recorded and is not authorized.

## Toward player-aware XGBoost

Keep `xgboost_c` and the Elo model unchanged. After an authorized page-1 comparison, review whether the October and March totals differ and whether `last_match_timestamp` stays at or before the requested cutoff. If they do, build an offline research table from those reconstructed rows and score it without replacing the deployed model. If they do not, do not buy the wider snapshot grid. Production features still require a publication time strictly before kickoff. Prospective player features, if added later, come from observations collected before kickoff rather than from backdated season totals.
