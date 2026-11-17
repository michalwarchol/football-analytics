# Player acquisition strategy

This note compares ways to collect player snapshots for a later player-aware model. It does not call FootyStats, train a model, or change a production prediction. `historicalSnapshots` stays false. `config/current-season.json` keeps `playerIngestion.enabled` false, so `pnpm daily` does not request players.

```text
pnpm data:players:acquisition-strategy
```

The command reads stored fixtures and the existing research snapshots. It rejects `--execute`. Reports are written under `services/ml/artifacts/player_data/strategy/`, which is gitignored with the rest of `services/ml/artifacts/`. Run the command again to rebuild them.

The prediction cutoff is kickoff minus 24 hours. Kickoff time is not the cutoff. A snapshot is usable for a fixture only when its requested instant is strictly before that cutoff and the snapshot belongs to the same league-season. A missing earlier snapshot leaves the fixture uncovered. The command does not invent player statistics for a snapshot that was not downloaded.

## What was measured

The five leagues have 17,936 finished matches with `INSTANT` kickoffs from 2016/2017 through 2025/2026:

| League | Finished matches | Matchday clusters | Clusters in one season |
| --- | ---: | ---: | ---: |
| Premier League | 3,800 | 431 | 41–48 |
| La Liga | 3,800 | 419 | 40–45 |
| Serie A | 3,800 | 410 | 38–43 |
| Bundesliga | 3,060 | 351 | 34–37 |
| Ligue 1 | 3,476 | 402 | 30–47 |

A matchday is a cluster of kickoffs that are under three days apart and that do not stretch more than three days past the cluster's first date. Bundesliga is not given 38 rounds. The stored history has no `POSTPONED` row in this window. The selection rule for a postponed kickoff is still implemented and tested: the stored kickoff is the cutoff source, and a later replay is not invented.

Premier League 2022/2023 still has no `PlayerMatchStatistics` rows and no membership with a non-null `validFrom`. The current season has 2,767 `CURRENT_OBSERVATION` player-season rows. The read compared `Match`, `ProspectivePrediction`, `PlayerSeasonStatistics`, `PlayerStatisticsSnapshot`, `DeployedModel`, and `RawProviderRecord` before and after. The counts did not change. Prospective predictions stayed at 202.

## Independent validation pilot

Eighteen Premier League 2022/2023 players are drawn from the later research snapshot with seed `20260301`. The first matching rule wins, then a hash rank fills the quota. Players outside every rule are not added to make the sample larger. Reference cells are null. Event chronology and publication time are both `UNVERIFIED`.

| Stratum | Population | Sampled |
| --- | ---: | ---: |
| Unresolved or changed club id | 11 | 4 |
| Zero appearances | 128 | 3 |
| Full-match, no goals, no assists | 17 | 3 |
| At least 10 goals | 7 | 3 |
| One to five appearances and under 450 minutes | 117 | 3 |
| At least 20 appearances and 1,800 minutes | 56 | 2 |

The full-match rule is not a confirmed goalkeeper list. Position is not stored. A defender who played every counted minute can enter it. The eleven club-id changes are the stored moves from provider club id `0` to a later id. None is a verified transfer, and absence from the earlier snapshot is not treated as one. 326 players matched none of the rules.

No independent player log was copied. StatsBomb open data, checked on 2026-11-17, lists Premier League 2003/2004 and 2015/2016, not 2022/2023. football-data.co.uk publishes match results, not player logs. Wikidata, FBref, Transfermarkt, Understat, and the Premier League site were not requested. A public page is not a reviewed link to a provider player id.

FootyStats minutes in this dataset are often an exact multiple of 90. That is not evidence that added time was included. Appearances do not say whether a one-minute substitute counts. A second yellow may be counted differently. A raw `last_match_timestamp` of 0 stays null.

## Historical cost and coverage

Uncached snapshots are priced at 4 pages. That is the largest complete Premier League response, not an observed `max_page` for every league. One retry is included in the HTTP figure. The configured `maxRetries` of 3 is not the estimate. Storage uses 450,000 bytes per new page. The two stored Premier League 2022/2023 cutoffs are reused only when a grid lands on those exact instants. The monthly grid does, and reuses those 7 pages. The other grids do not.

| Strategy | Snapshots | New requests | HTTP attempts | New storage | Mean age | Max age | Older than 7 days |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Three per season | 150 | 600 | 1,200 | 270 MB | 48.5 days | 117.1 days | 92.7% |
| Five per season | 250 | 1,000 | 2,000 | 450 MB | 28.2 days | 70.5 days | 88.2% |
| Monthly | 506 | 2,016 | 4,032 | 907 MB | 15.6 days | 30.8 days | 77.7% |
| Biweekly | 1,037 | 4,148 | 8,296 | 1.87 GB | 8.1 days | 13.9 days | 48.9% |
| Weekly | 2,047 | 8,188 | 16,376 | 3.68 GB | 4.7 days | 6.9 days | 0% |
| Before each matchday | 2,013 | 8,052 | 16,104 | 3.62 GB | 1.1 days | 3.4 days | 0% |

Every strategy covers all 17,936 finished matches in this simulation, including the first 14 days of each season, because the opening snapshot is placed before the first prediction cutoff. Actual stored snapshots cover 306 of those matches, all in Premier League 2022/2023. Independently verified coverage is `UNVERIFIED`, not a measured zero.

The recommended historical frequency is one snapshot before each matchday. It is the cheapest schedule that covers at least 99 percent of finished matches, covers at least 95 percent of early-season matches, and leaves at most 5 percent of covered matches older than 7 days. Weekly also meets that bar and costs slightly more. Three, five, monthly, and biweekly snapshots leave too many matches on totals that are more than a week old.

## Pilot

Do not start with all 50 league-seasons. The comparison uses the recommended matchday grid.

| Scope | Finished matches | Snapshots | New requests | HTTP attempts | Train | Development validation | Exposed holdout |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A. Premier League 2022/2023 | 380 | 45 | 180 | 360 | 380 | 0 | 0 |
| B. Premier League 2021/2022–2023/2024 | 1,140 | 137 | 548 | 1,096 | 760 | 380 | 0 |
| C. Five leagues, those three seasons | 5,404 | 611 | 2,444 | 4,888 | 3,652 | 1,752 | 0 |
| D. Five leagues, ten seasons | 17,936 | 2,013 | 8,052 | 16,104 | 12,681 | 1,752 | 3,503 |

Scope B is the smallest set with a later season. 2021/2022 and 2022/2023 are inside the original training window. 2023/2024 is the existing development-validation season. 2024/2025 and 2025/2026 stay out, because those published evaluations are not an untouched test. Scope A has no later season. Scope C multiplies the same membership problem by five. Scope D would score the exposed holdout again.

The two stored 2022/2023 responses are not on this matchday grid, so the pilot does not reuse their 7 pages. For this Premier League pilot, 4 pages is the largest snapshot already observed in that league. A real import must still stop at the pager's `max_page` when it is smaller, and must not stop at 4 when the pager reports more.

Any later comparison has to refit the baseline and the player model on the same pilot rows. Scoring the published production artifact is not the incremental value of player features. Publication time and dated membership remain unverified, so the pilot is retrospective research.

## Prospective collection

The plan starts at 2026-11-17 00:00 UTC. 500 stored fixtures already have a prediction cutoff at or before that instant. 1,252 fixtures in 2026/2027 still have a later cutoff. Each league is scheduled from its own fixtures. Completed current checkpoints set the page ceiling: Premier League 3, La Liga 4, Serie A 4, Bundesliga 3, Ligue 1 3.

| Strategy | League refreshes | Minimum requests | Ceiling requests | HTTP ceiling | Per week | Per month | Max age |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Daily | 958 | 958 | 3,260 | 6,520 | 117.9 | 512.5 | 1.0 day |
| Before each matchday | 132 | 132 | 451 | 902 | 16.3 | 70.9 | 3.4 days |
| Twice weekly | 273 | 273 | 929 | 1,858 | 33.6 | 146.0 | 3.8 days |
| Weekly | 139 | 139 | 473 | 946 | 17.1 | 74.4 | 6.8 days |
| Fixture-aware | 210 | 210 | 709 | 1,418 | 25.6 | 111.5 | 0.4 day |

The Minimum requests column in the table above was calculated by skipping later pages when page 1 matched a stored checksum. That assumption is withdrawn. A matching checksum for page 1 does not show that later pages are unchanged, and FootyStats has not provided a trustworthy whole-snapshot version. The budget to plan against is the Ceiling requests column. A later run of the strategy command sets the minimum equal to that ceiling. The recommended prospective frequency is still one refresh before each matchday. It covers every remaining cutoff, stays inside 7 days, and does not refresh a league in a week with no match. Weekly is close in cost and older. Daily and fixture-aware buy freshness with several times the requests.

A future run needs its own `--execute`, an explicit league list, and `--budget` equal to that run's ceiling. The HTTP cap is twice the budget when retries are pinned at one. This command does not implement that run.

## Prospective research label

`playerSnapshotUsableBeforeCutoff` is unchanged. A current observation with a null `publishedAt` stays ineligible for production. That is the right production rule while the provider does not send a publication time. It also makes a row ineligible when this application really did receive every page before the cutoff.

A separate research decision may accept that row when all of the following hold:

- The row is a prospective observation, not a reconstructed `max_time` download.
- Every required page has a checksum, a `fetchedAt`, and a `firstObservedAt`, and each of those instants is strictly before the prediction cutoff.
- The observation time is the latest of those page clocks. An earlier page is not backdated over a later one.
- `lastMatchAt` is present and at or before the cutoff.
- The completed snapshot is inside the freshness threshold.
- `publishedAt` stays null unless the provider sent it. `requestedCutoff` is not used as the observation time.

Reconstructed historical files are not relabeled.

## Feature catalog

The catalog adds home, away, and difference views. Nothing is computed or activated. Age is not on the research row, so `squad_average_age` and `squad_weighted_age` are blocked. Cumulative minutes are not recent workload. Injuries, availability, expected lineups, and player-match totals are not features.

The features to build first describe how goals and minutes are spread, not another team scoring rate:

- `squad_goal_concentration` and `squad_minutes_concentration` are Herfindahl sums of squared shares.
- `top_scorer_goal_share` is the largest goal total divided by the squad sum. It is the same ratio as the existing `top_scorer_contribution` proposal.
- `top3_scorers_goal_share` uses the three largest totals. Ties break on provider player id.
- `squad_depth` counts verified members with at least 450 minutes.
- `squad_active_players` counts verified members with minutes greater than zero.

A null input stays null. A zero denominator stays null. A player with an unresolved club id, a suspected club change, or a total that may include another club makes the squad feature null. The club id on a reconstructed row is not dated membership. The selected snapshot must be strictly before the prediction cutoff. None of these fields is production-eligible.

## Phase 5.3B.2C

The offline matrix is built with `pnpm data:players:features`. It does not train, does not call FootyStats, and does not enable the features in production. The calculation and the coverage result are in [player feature engineering](player-feature-engineering.md). The paid matchday pilot for Premier League 2021/2022–2023/2024 remains a separate authorization: 548 successful requests and an HTTP cap of 1,096. The current exploratory coverage does not justify that collection.
