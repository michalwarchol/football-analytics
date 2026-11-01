# Advanced machine learning

Phase 4 fits two multiclass gradient-boosted models on the aligned historical league fixtures. The target is the regulation result: home win (`H`), draw (`D`), or away win (`A`). The models return class probabilities. They do not place bets, read bookmaker prices, or treat a probability as a certain result.

The implementation is `football_analytics_ml.advanced`. Commands:

```bash
pnpm ml:advanced:train
pnpm ml:advanced:evaluate
pnpm ml:advanced:compare
pnpm ml:advanced:features
```

Training reads the Parquet variants under `services/ml/data/processed/cross-competition`. It does not call a paid API and it does not update PostgreSQL. Outputs go to `services/ml/artifacts/advanced-ml/`. Phase 3 files under `services/ml/artifacts/models`, `services/ml/artifacts/reports`, and `services/ml/artifacts/predictions` are left in place.

The configuration is `config/advanced-ml.json`.

## Datasets

| Variant | File | Features |
| --- | --- | --- |
| A | `variant_a_league_only.parquet` | League registry only |
| B | `variant_b_league_schedule.parquet` | League features plus cross-competition schedule |
| C | `variant_c_full_context.parquet` | Variant B plus regulation-time cup performance and experimental cross-competition Elo |

The three frames share match id, kickoff, cutoff, and result. Identifiers and `home_goals`, `away_goals`, and `match_result` are not model inputs.

## Preprocessing

`Preprocessor.fit` sees only the rows passed to it.

- Identifier columns and target columns are rejected.
- A candidate outside the versioned league or `cross_competition_v1` registry is rejected.
- A column that is entirely null, or constant, on the fit rows is dropped. The Parquet file is not rewritten.
- Numeric missing values stay missing. XGBoost and LightGBM use their native missing-value split. Missing values are not replaced with zero.
- A column with a partial training missing rate, between 1% and 99% in the default config, also gets a `{column}__is_missing` indicator.
- A categorical column is encoded with categories learned on the fit rows. An unseen category becomes `-1`. The current registries are numeric, so this path is reserved for a future leakage-safe code.
- Tree models are not scaled.

The fitted column order and category maps are stored in `metadata.json` beside the model.

## Models

Both algorithms are trained on CPU.

XGBoost uses `multi:softprob`, `tree_method=hist`, and `device=cpu`. The Linux wheel of the installed XGBoost release declares `nvidia-nccl-cu13`. Training does not request a GPU.

LightGBM uses `objective=multiclass`, `device_type=cpu`, and `deterministic=true`. Early stopping passes `eval_X` and `eval_y`.

Class column 0 is `H`, column 1 is `D`, and column 2 is `A`. A probability vector is rejected when a value is non-finite, outside `[0, 1]` by more than `1e-5`, or the three values do not sum to 1 within that tolerance. Rows inside the tolerance are rescaled so the stored vector sums to 1.

The saved probability label on the primary models is `uncalibrated`.

## Hyperparameters

The search is a four-point deterministic grid in `config/advanced-ml.json`. Optuna is not used. The same random seed is stored with every trial.

For each algorithm and each dataset variant, the grid is scored on expanding windows inside 2016/2017–2022/2023:

| Fit seasons | Early stopping | Scored season |
| --- | --- | --- |
| 2016/2017–2018/2019 | 2019/2020 | 2020/2021 |
| 2016/2017–2019/2020 | 2020/2021 | 2021/2022 |
| 2016/2017–2020/2021 | 2021/2022 | 2022/2023 |

The scored season is not used to grow trees or to stop them. The tree count is the early-stopped count on the last season of the training window. That fold log loss is the selection score. It is not an independent estimate of a tree count chosen on a different sample.

The selected setting is the lowest mean fold log loss, then the lowest mean Brier score, then the shallower tree. The final model is refit on 2016/2017–2022/2023 with the median selected tree count and no early stopping. Development validation, 2023/2024, is not used for the grid, for early stopping, or for feature dropping.

2024/2025 and 2025/2026 are refused as training, tuning, early-stopping, or calibration seasons. 2026/2027 is an ongoing season on the current calendar and is excluded before the split.

## What is stored

Each model directory contains `model.json` (XGBoost) or `model.txt` (LightGBM) and `metadata.json`. Metadata records the variant, dataset fingerprint, feature registry version, training and validation seasons, feature order, class order, hyperparameters, preprocessing, library versions, seed, training time, and development metrics.

`pnpm ml:advanced:evaluate` reloads each model and checks that the development ledger is reproduced.

Prediction ledgers:

- `predictions/development_validation.parquet`
- `predictions/exposed_retrospective.parquet`
- `predictions/walk_forward.parquet`

Retrospective rows have `logged_at` null. A prospective row is accepted only when `logged_at` is strictly before kickoff and the observed result is empty. This run does not invent prospective timestamps for historical matches. `prospective/protocol.json` records that no future fixture was available in the aligned finished-match table.

## Known limitations

- Result availability is an assumed delay, not a provider publication time.
- Some imported cup scores do not have verified regulation-time semantics. Those matches can count as schedule but not as goals, expected goals, or form.
- Historical publication times are partly assumptions. See `docs/phase-4-readiness.md` and `docs/data-quality-audit.md`.
- The exposed seasons were already used while the statistical models were developed.
- Feature importance is not a causal effect. Correlated features share credit.
- No ensemble is trained in this phase.
