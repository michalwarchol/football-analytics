# Cross-competition features

League-only features keep feature schema `1.0.0` and dataset version `1.1.0`. Their names and calculations are unchanged. `home_avg_goals_scored_last_5` still uses earlier domestic-league matches inside the prediction-target competitions.

The new set is `cross_competition_v1`. It is defined in `services/ml/config/cross-competition-features.json`.

## Variants

All three variants use the same target matches, prediction cutoffs, labels, and season keys.

| Variant | Contents |
| --- | --- |
| A, league only | Existing league-only features |
| B, league plus schedule | A plus schedule and cup-participation indicators |
| C, full context | B plus regulation-time performance features and experimental cross-competition Elo |

Qualification rounds and domestic super cups stay out of the default context categories.

## Cutoff

The default prediction cutoff is 24 hours before kickoff. A context match is eligible when its kickoff is an instant, its status is finished, and `kickoff + availability delay` is strictly before the cutoff.

The default delay is 3 hours. That delay is an assumption, not a provider publication time. The feature config also records a 24-hour delay for a sensitivity rebuild. The target match, a cup match with the same kickoff, and a future cup match do not enter the features.

## Schedule

Schedule features use every eligible context match. A score is not required.

Null means the team has no eligible prior fixture in the context scope. Zero means the team has earlier fixtures and none in that window. `home_days_since_last_european_match` stays null when the team has no earlier European match, even if other fixtures exist. `home_schedule_sample_count` carries the sample size.

Away counts ignore neutral and `no_home_away` fixtures. Those fixtures still count as matches.

`home_short_rest_matches_last_10` counts matches in the previous 10 days whose previous fixture was fewer than four days earlier.

## Performance

Performance features use regulation-time scores: `REGULATION`, `AFTER_EXTRA_TIME`, and `SHOOTOUT`. The stored `homeGoals` value is the 90-minute score, including when extra time or penalties followed. `UNKNOWN` scores and null scores are excluded. A legacy league row with a null `scoreSemantics` and a stored score is treated as regulation.

xG and xGA use one configured provider. If any selected match lacks the value, the average stays null and the sample count says how many values were present. Providers are not averaged together. Opponent strength is not invented for these averages. Goals against a lower-division side are not rescaled.

`home_recent_cup_win_rate` is wins among up to the last 10 eligible cup results. It is null when that sample is empty.

## Cross-competition Elo

`home_elo`, `away_elo`, and `elo_difference` remain the league-only ratings.

`home_elo_all_comp` is a separate rating. It starts at 1500. Matches with unknown score semantics are skipped. A neutral match uses home advantage 0. Matches that share an availability timestamp do not update each other. `home_elo_all_comp_is_prior` is 1 when the team has no earlier eligible result, so the 1500 value is visibly a prior. This rating is experimental and is not required by the schedule features.

## Generation

```bash
pnpm ml:dataset:build:cross-competition
```

The command reads PostgreSQL. It does not call FootyStats. Output goes to `services/ml/data/processed/cross-competition/` and does not replace the Phase 2 or Phase 3 dataset directories.
