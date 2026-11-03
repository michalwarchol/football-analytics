# Production model refit

Version `1.0.0` stays the primary prospective model. `pnpm ml:prospective:refit` only writes a plan. `pnpm ml:prospective:refit --execute` trains two new local artifacts and does not call FootyStats, does not store a live prediction, and does not promote either model.

## Why the training window is longer

`xgboost_c` `1.0.0` was fit on 2016/2017–2022/2023. `elo` `1.0.0` was fit through 2023/2024. Those fits are unchanged.

The shadow candidates `xgboost_c` `1.1.0` and `elo` `1.1.0` use finished domestic-league matches from 2016/2017 through 2025/2026. The aligned Dataset C file contains 17,936 of those matches and no 2026/2027 rows. A production model that will predict 2026/2027 can use every completed earlier season. It still cannot use the match being predicted, a later result, or a season total that was not available at the feature cutoff.

## Why the exposed seasons are not a new test

2024/2025 and 2025/2026 were already used while the earlier models were being developed. They may now be extra training history. They are not an untouched holdout, they are not a hyperparameter search set, and a score on those seasons is not independent evidence for `1.1.0`. The refit report stores `independent_historical_evaluation` as null. The next independent evidence is a genuine prospective prediction created after this refit, before kickoff.

## Frozen configuration

No Optuna run, grid search, or early stopping is repeated. XGBoost keeps the approved development settings:

- `max_depth` 2
- `learning_rate` 0.05
- `min_child_weight` 40
- `subsample` 0.9
- `colsample_bytree` 0.9
- `reg_lambda` 2.0
- `reg_alpha` 0.1
- `n_estimators` 101
- `random_state` 42

Class order remains H, D, A. Missing values stay missing. The train-only preprocessor may drop a column that is constant on this longer sample. Two published points-per-game columns were constant on the 17,936-row sample and were dropped. The feature registry itself is unchanged.

Elo keeps regularization `C` 10, K 20, home advantage 100, initial rating 1500, and off-season regression 0. The logistic map is fit separately in each of the five leagues on the stored point-in-time `elo_difference`. A team with no earlier eligible result stays at 1500, including a promoted or returning club. Live inference does not read a frozen rating table. It recomputes `elo_difference` from results whose availability is strictly before the prediction cutoff, including current-season results, and it does not apply the target match.

## Commands

```bash
pnpm ml:prospective:refit
pnpm ml:prospective:refit --execute
```

The execute command writes:

- `services/ml/artifacts/prospective/xgboost_c/1.1.0/`
- `services/ml/artifacts/prospective/elo/1.1.0/model.json`
- `services/ml/artifacts/prospective/reports/production_refit.json`
- `services/ml/artifacts/prospective/reports/model_versions.json`

`services/ml/artifacts/prospective/deployment.json` remains version `1.0.0`. Reloading each new artifact reproduced its fitted probabilities with a maximum absolute difference of 0.
