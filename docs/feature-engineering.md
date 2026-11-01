# Feature engineering

Phase 2 turns stored matches into a point-in-time training table. It does not train a model. Fitting and scoring are described in [statistical-models.md](statistical-models.md), [model-training.md](model-training.md), and [model-evaluation.md](model-evaluation.md).

The implementation lives in `services/ml/src/football_analytics_ml`. Prisma remains the only schema owner. The Python process opens PostgreSQL read-only and writes Parquet and JSON under `services/ml/data/processed/`.

## Data flow

```text
PostgreSQL (Prisma schema)
  FootballRepository  SELECT only
        │
        ▼
DatasetConfig
  cutoff, result-availability delay, competition scope, one statistics provider
        │
        ▼
Point-in-time partition
  labeled matches, history-only matches, exclusions with reasons
        │
        ▼
Team timelines + Elo replay
  prior matches whose assumed availability is strictly before the cutoff
        │
        ▼
Feature registry columns + targets
        │
        ▼
training_dataset.parquet
dataset_metadata.json
data_quality_report.json
```

Identifiers and targets are stored beside the features and are not model inputs:

| Role | Columns |
| --- | --- |
| Identifier | `match_id`, `competition_id`, `competition_name`, `season_id`, `season_name`, `home_team_id`, `away_team_id`, `kickoff_time`, `prediction_cutoff` |
| Target | `home_goals`, `away_goals`, `match_result` (`H`, `D`, `A`) |
| Feature | The versioned registry in `features/registry.py` |

Feature schema version `1.0.0` has 66 feature columns. Dataset version `1.1.0` adds `competition_name` and `season_name` as identifier columns. Feature calculations are the same as `1.0.0`. Every feature column records its description, dtype, source, calculation, missing-value policy, and point-in-time rule. The same list is copied into `dataset_metadata.json`.

## Prediction cutoff

The default cutoff is 24 hours before kickoff:

```text
prediction_cutoff = kickoff_time - cutoff_hours
```

Only `kickoffPrecision = INSTANT` is a UTC instant. `DATE_ONLY` and `CLOCK_WITHOUT_ZONE` are excluded from the labeled dataset and are not used as historical results. A naive timestamp is rejected.

All timestamps are converted to UTC.

## What may enter a feature row

For match `M` at cutoff `C`:

1. A previous match may contribute its score only when it is `FINISHED`, both goal counts are present and non-negative, its kickoff precision is `INSTANT`, and `kickoff + result_availability_delay < C`.
2. The default delay is 3 hours. It is a modeling assumption: about two hours to finish the match plus one extra hour before treating the score as knowable. It is not a publication timestamp. The assumption is stored in the dataset metadata.
3. `MatchStatistics` for that previous match use the same delay, because those rows have no publication timestamp. Only the configured provider is read. The default provider is `footystats`.
4. Statistics from `M` itself are never features of `M`. They can only become features of a later match, after the delay.
5. A `TeamStatisticsSnapshot` is used only when `availability = PUBLISHED`, `publishedAt < C`, and `asOf < C`. `UNKNOWN` and `RECONSTRUCTED` rows are ignored. A null `publishedAt` is ignored. `asOf` and `fetchedAt` are not treated as publication times.
6. Matches from another competition are ignored unless that competition id is listed in `competition_scope`. The CLI scope is the requested competition only, including its other seasons as history when they exist.
7. A non-final status (`LIVE`, `POSTPONED`, `SCHEDULED`, and the rest) is not a completed result, even if goal columns are filled.
8. Duplicate match ids are excluded and reported. They do not become two training rows.

Same-kickoff matches do not update each other. Elo applies every result that shares an availability timestamp from the same pre-match ratings. Rolling windows use a strict kickoff limit, so an equal kickoff is outside the window.

History is not wiped at a season boundary. A previous season inside the same competition scope stays visible. Elo uses the configured offseason regression, which defaults to 0, so a rating carries into the next season. A team with no earlier match in the selected competitions, including a newly promoted team, starts at the initial rating and has null rolling rates. Rest days keep the gap across the offseason. Naming a second competition in `pnpm ml:dataset:build:historical` is an explicit scope change. Competitions that are not named stay out of the history.

## Rolling statistics

Windows are the last 3, last 5, and last 10 eligible matches, or fewer when that is all the history. The sample-count column is the number of matches actually used. Zero means there were none. It is not a made-up rate.

Goals, points, results, and goal difference are always present on an eligible match. Their averages are null only when the sample count is zero.

Shots, shots on target, corners, xG, xGA, and xG difference use a complete window. If any selected match lacks the value, the average is null and the sample count reports how many values were present. A missing number is never stored as zero. A real zero from the provider stays zero.

The exported table includes:

- last 5: goals scored, goals conceded, points, goal difference, win/draw/loss percentages, shots, shots on target, corners, xG, xGA, xG difference, plus sample counts
- last 10 and last 3: goals scored and the sample count
- venue history, not a fixed window: the home team's previous home win percentage and home goals scored, and the away team's previous away win percentage and away goals scored

`home_goal_difference_last_5` is the mean of scored minus conceded, not the sum.

xG comes from one provider. FootyStats xG and another provider's xG are never averaged. If that provider has no xG, the xG columns stay null and the metadata records `xg_values_present: false`. The rest of the dataset is still built.

## Form

`home_form_last_5` is the home team's recent form in either venue. It is not "form in home games".

The score is a weighted average of points (3, 1, 0), so it lies between 0 and 3. The default weighting is `linear_recency`: the oldest match in the available window has weight 1 and the newest has weight equal to the number of matches. Weights are renormalized when fewer than 5 or 10 matches exist. An empty window is null.

`form_difference` is `home_form_last_5 - away_form_last_5`.

Wins, draws, losses, and goal difference are separate rolling columns. Opponent strength is not applied. Adding it later has to be tested on its own, from information available before the cutoff.

## Elo

Defaults, not fitted on this dataset:

| Parameter | Default | Role |
| --- | --- | --- |
| Initial rating | 1500 | Team with no prior eligible result, including a newly promoted side |
| K-factor | 20 | Step size after a result |
| Home advantage | 100 | Added only inside the expected-score calculation |
| Offseason regression | 0 | Fraction of the gap to 1500 removed when the season id changes |

Expected home score:

```text
E = 1 / (1 + 10 ^ (-((R_home + home_advantage) - R_away) / 400))
```

A win scores 1, a draw 0.5, a loss 0. The stored `home_elo` and `away_elo` do not include home advantage. `elo_difference` is `home_elo - away_elo`.

Regression of 0 keeps the rating across seasons. A value of 1 returns the team to 1500 before the first match of a new season, without rewriting earlier rows. Choose a non-default value from training rows only. Do not search for a K or a home advantage on the full history and then quote that fit as out-of-sample performance.

## Schedule

`home_days_since_previous_match` is null when the team has no eligible prior match inside the competition scope. That is missing history, not a claim that the club played nothing. Zero is used for `home_matches_last_7_days` (and the 14- and 30-day counts) only when the team already has an earlier eligible match and none of those kickoffs fall in the window.

The previous kickoff must be an `INSTANT` that already passed the availability rule. A date-only kickoff is not treated as "played yesterday".

`rest_days_difference` and `matches_last_7_days_difference` are null when either side is null.

## Published snapshots

`home_published_overall_ppg` and `away_published_overall_ppg` read the latest snapshot key `preMatchOverallPpg` that passes the publication rule. The FootyStats demonstration snapshots are `UNKNOWN` with a null `publishedAt`, so both columns are null on that dataset. The points-per-game numbers in those JSON payloads are not copied into the features.

## Missing values

Null means "not knowable" or "not enough complete history". Sample counts use 0 for "we looked and found no eligible matches". Schedule counts use null for that same situation, because a team may have played outside the competition scope.

The quality report lists a missing count and a completeness rate for every feature. Opening fixtures of the 2018/2019 demonstration season are the main source of null rolling rates: each club's first match has no prior league result.

## Leakage checks

`features/validation.py` checks the built frame: unique match ids, cutoff alignment, chronological order, null rates when sample counts are zero, complete-case shot and xG windows, and agreement between Elo, goal difference, and the result label.

The tests in `services/ml/tests/test_leakage.py` rebuild synthetic seasons after changing a current result, a future result, a kickoff, a status, a competition, a provider, and a snapshot. Those tests are the leakage evidence. A single structural check is not.

## Reproducibility

`source_fingerprint` is a SHA-256 of the match ids, kickoffs, scores, selected provider statistics, and snapshot provenance fields. Two builds from the same rows produce the same frame and the same fingerprint. `generated_at` changes and is stored only in the metadata.

Elo parameters and the availability delay are part of the metadata, so a later training run can see which assumptions produced the file.

## What this phase does not do

- It does not fit a model or a preprocessing scaler.
- It does not turn a probability into a certainty.
- It does not read odds. FootyStats prices from the current importer have `timingKnown = false`, so they stay out of the training table.
- It does not mix xG methodologies.
- It does not claim that one Premier League season measures predictive performance.
