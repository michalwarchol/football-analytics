# Historical datasets

This document covers how to generate the first training table and how to split it later. Feature definitions and leakage rules are in [feature engineering](feature-engineering.md). Timestamp meanings are in [historical data integrity](historical-data-integrity.md).

## Generate the demonstration dataset

PostgreSQL must already contain the FootyStats demonstration season. The dataset command does not call FootyStats and does not need `FOOTYSTATS_API_KEY`.

```bash
cp .env.example .env
pnpm db:up
pnpm db:migrate
pnpm data:ingest:footystats:demo

pnpm ml:dataset:build -- \
  --competition "Premier League" \
  --season "2018/2019" \
  --cutoff-hours 24 \
  --output services/ml/data/processed
```

Relative `--output` paths are resolved from the repository root. Omitting `--output` writes to `services/ml/data/processed/`.

The command:

1. Opens PostgreSQL with session characteristics `READ ONLY`. The setting is committed on connect so a later pool rollback does not restore a writable session.
2. Loads every season of the named competition. `--season` chooses which season is labeled. Other seasons of that competition would be history only. Other competitions are not loaded.
3. Builds features, runs the temporal checks, and refuses to write Parquet if those checks fail.
4. Writes three files and prints a short summary.
5. Counts the source tables before and after. A change fails the command.

Outputs, all gitignored except the directory placeholder:

| File | Contents |
| --- | --- |
| `training_dataset.parquet` | One row per eligible match, sorted by kickoff and match id |
| `dataset_metadata.json` | Schema version, cutoff, availability assumption, Elo defaults, fingerprint, feature definitions |
| `data_quality_report.json` | Exclusions, missing values, per-team history, temporal checks |

Useful extra flags:

```bash
pnpm ml:dataset:build -- \
  --competition "Premier League" \
  --country England \
  --season "2018/2019" \
  --cutoff-hours 24 \
  --result-delay-hours 3 \
  --statistics-provider footystats \
  --elo-initial 1500 \
  --elo-k 20 \
  --elo-home-advantage 100 \
  --elo-offseason-regression 0
```

`--country` is required only when two stored competitions share a name.

## Demonstration run

The current FootyStats demonstration load produced:

- 380 source matches, all `FINISHED` with `INSTANT` kickoffs
- 380 labeled rows, 0 exclusions
- 66 feature columns
- kickoffs from 2018-08-10 19:00 UTC through 2019-05-12 14:00 UTC
- 760 match-statistic rows and 760 team snapshots from FootyStats
- xG present on the source rows
- every snapshot `UNKNOWN`, so both published points-per-game features are null on all 380 rows
- source table counts unchanged

Results in that file: 181 home wins, 71 draws, 128 away wins.

Rolling rates are null on a club's first league appearance in this extract (10 home openings and 10 away openings). Venue rates are null on each club's first home match or first away match (20 rows for each venue feature). Sample-count columns stay 0 in those cases rather than disappearing. Elo on an opening appearance is the initial rating, 1500.

Those nulls are expected. They are not a failed import.

## Chronological splits

`football_analytics_ml.dataset.splits` provides date splits, season splits, expanding walk-forward folds, and season-level holdouts.

Rules:

- Rows are sorted by kickoff and match id. They are not shuffled.
- A match is in at most one of train, validation, and test inside a single split.
- Walk-forward evaluation windows do not overlap. A later fold may train on matches that an earlier fold evaluated.
- Season lists must be disjoint, must cover every season in the frame, and must run forward in time.
- `reserve_recent_complete_seasons` puts the most recent completed seasons in test, the previous block in validation, and the earlier seasons in train.
- An ongoing season passed in `ongoing_season_names` is removed before that assignment. It is not the test set. `infer_ongoing_season_names` treats `YYYY/ZZZZ` as finished on 1 July of `ZZZZ`. That is a scheduling assumption for leagues that end in May, not a provider status. On 1 November 2026, `2026/2027` is ongoing and `2025/2026` is complete under that rule.
- `walk_forward_season_splits` expands the training seasons and keeps evaluation seasons disjoint.
- `fit_rows` returns the training subset. Scalers and imputers, when a later phase adds them, are fitted there only.

The historical command can write the assignment without fitting anything:

```bash
pnpm ml:dataset:build:historical -- \
  --competition "Premier League" \
  --country England \
  --holdout-complete-seasons 1 \
  --validation-seasons 1
```

That writes `season_split.json` next to the Parquet file. It does not train a model. One stored season is not enough for this holdout: the helper requires a training season plus the requested validation and test seasons.

A split of the single demonstration file emits a warning: one season is not sufficient evidence of model performance. The helper still returns the slices so the mechanics can be tested. It does not claim a score.

## Several competitions and seasons

`pnpm ml:dataset:build` still loads one competition. Every season of that competition is history. `--season` chooses which season is labeled.

`pnpm ml:dataset:build:historical` loads each named competition into one explicit scope. Repeated `--season` labels those seasons and leaves the other loaded seasons as history. `--per-season` also writes one subdirectory per labeled season. The combined file keeps `competition_id`, `competition_name`, `season_id`, and `season_name` on every row. Those are identifiers. The 66 feature columns are unchanged.

A competition that is not named is not loaded. Elo, form, and rest days do not cross that boundary. Putting two leagues in one command is a deliberate choice: a team that appears in both then has both histories. Do not do that to fill a promoted team's missing league history. A team with no prior match in the selected scope starts at the initial Elo rating and has null rolling features.

Dataset version `1.1.0` records the added identifier columns. Feature schema `1.0.0` is the same calculation as before.

## Point-in-time limits of this file

The result delay is an assumption. A goal scored in a match that kicked off 10 hours before the target is not treated as known at a 24-hour cutoff, which is conservative, but the 3-hour delay is still not proof of when FootyStats published the score.

Match statistics use that same assumption because `MatchStatistics` has no `publishedAt`. If a later provider supplies a real publication time, prefer that over the delay.

The published points-per-game columns are in the schema so the provenance rule is executable. On this extract they are empty by design.

Schedule features only see this competition. A null "days since previous match" means "no earlier eligible match in scope". The club may have played a cup tie that was not imported.

Odds are not columns. Their capture time is unverified.

## Later model integration

A later training job should:

1. Read the Parquet file and the metadata together.
2. Drop identifier columns and target columns from the model matrix.
3. Keep nulls. Do not fill them with zero inside the trainer unless the training spec says so and records it.
4. Fit any preprocessing on training rows only, using `fit_rows` or an equivalent walk-forward fold.
5. Select Elo's K, home advantage, and offseason regression on training data only, then rebuild or replay ratings. Do not tune them on the full 2018/2019 table and then evaluate them on the same matches.
6. Wait for more seasons before reporting accuracy, calibration, or log loss as evidence.

The FastAPI process still only exposes health. It does not serve predictions.
