# Offline player features

`pnpm data:players:features` builds a match-level matrix from the stored player research dataset and the fixtures already in PostgreSQL. It does not call FootyStats, does not train a model, and does not change production features, predictions, or deployed model versions.

The calculation lives in `apps/api/src/ingestion/players/features/`. It reuses the existing prediction cutoff, the latest-snapshot rule, and the production publication check. The Python package `football_analytics_ml.player_features` only writes parquet and descriptive correlations. Those columns are not in the production feature registry.

Artifacts go to `services/ml/artifacts/player_data/features/`.

## Policies

`STRICT_VERIFIED` uses the production snapshot rule. A reconstructed file, a null `publishedAt`, missing dated membership, or totals that are not known to be club-specific makes the feature null. That rule is not relaxed here.

`EXPLORATORY_RECONSTRUCTED` can group players by the provider club id on a reconstructed snapshot. That id is not verified historical membership. Every exploratory record is `exploratoryOnly`, with `trainingEligible` and `productionEligible` false, and `historicalMembershipVerified` false. Unresolved club ids are left out of every team. A player with two different nonzero club ids is not assigned to either club. Neither policy authorizes training.

## Features

The matrix has home, away, and `diff_` columns for:

- `squad_goal_concentration` and `squad_minutes_concentration`, the Herfindahl sums of squared shares
- `top_scorer_goal_share`, which is not also stored as `top_scorer_contribution`
- `top3_scorers_goal_share`, with ties broken by provider player id
- `squad_depth`, players with at least 450 cumulative season minutes
- `squad_active_players`, players with minutes greater than zero

A difference is home minus away and is null when either side is null. A missing statistic stays null. A zero denominator stays null. A count of zero stays zero. Cumulative minutes are the season total on the snapshot, not recent workload. `squad_active_players` is not an injury or lineup estimate.

`squad_depth_elapsed_fixture_share` is a diagnostic for the fixed 450-minute threshold. It is summarized in the quality report and is not a matrix column. It treats each completed fixture before the cutoff as 90 minutes and counts players at or above half of that cumulative time.

## Snapshot selection

The prediction cutoff is kickoff minus the configured hours. The selected snapshot is the latest one in the same competition and season whose selection instant is strictly before that cutoff. A reconstructed file uses `requestedCutoff` as an as-of boundary. That instant is not a publication time. A prospective file would use its observation clock. Snapshots are not interpolated, carried into the next season, or filled forward.

The stored matrix uses the unlimited-age view. Coverage is reported again at 7, 14, 30, and 60 days. A match with a preceding snapshot can still have null features.

## What the current files do not show

Historical publication time, dated membership, and independent match logs remain unverified. The 18-player validation pilot has no verified reference values. The manual check for appearances, minutes, goals, and assists is described in the quality report. Passing that check still needs a separate training authorization.

The proposed Premier League 2021/2022–2023/2024 collection, 548 successful requests and 1,096 HTTP attempts, is not justified by these six features and is not run. A cached snapshot can be reused when it meets an explicit cutoff and freshness rule. A page 1 checksum is not evidence that later pages are unchanged, so cost estimates no longer skip those pages. A pre-season `max_time` response is not assumed to contain a valid player population.

Match outcomes are not feature columns.
