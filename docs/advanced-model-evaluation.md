# Advanced model evaluation

Phase 4 uses the same log loss and multiclass Brier score as `docs/model-evaluation.md`. Log loss is the mean natural log loss of the observed class. The multiclass Brier score is the mean, over matches, of the sum of squared errors across home win, draw, and away win. It is not divided by 3 and it lies in `[0, 2]`. Accuracy is reported and is not the ranking key.

Per-class log loss is the same log loss restricted to matches whose observed result is that class. Expected calibration error uses the existing ten fixed bins of width 0.1. Binning does not change the stored probabilities.

## Periods

| Role | Seasons | Used to choose the model |
| --- | --- | --- |
| Historical training | 2016/2017–2022/2023 | Yes, as training rows |
| Search folds | 2020/2021, 2021/2022, 2022/2023 | Yes, to pick the grid point and the tree count |
| Development validation | 2023/2024 | No. This is the ranking sample |
| Frozen walk-forward | the same three search seasons, with the chosen settings held fixed | No. Stability only, and the seasons overlap the search |
| Exposed retrospective evaluation | 2024/2025 and 2025/2026 | No |
| Prospective | a fixture logged before its kickoff | No historical result is used |

Do not describe 2024/2025 or 2025/2026 as an untouched holdout. Reports label those metrics `EXPOSED RETROSPECTIVE EVALUATION`.

The ongoing 2026/2027 season is not a training label. A live forecast is a row written before kickoff. Reloading a historical prediction and attaching today's clock is not a prospective evaluation.

## Comparison

`pnpm ml:advanced:compare` ranks every model on the shared development fixtures:

- historical baseline, Elo, Poisson, and Dixon–Coles from the Phase 3 prediction files
- context logistic, context Poisson, and context Dixon–Coles when their ledger covers the same fixtures
- XGBoost and LightGBM on variants A, B, and C

The sort key is development log loss, then development Brier score. Exposed log loss is printed beside the rank and is not an input to it. Baseline log loss is recomputed with the shared metric functions. A recomputed value that disagrees with the published Phase 3 comparison by more than `1e-6` stops the report instead of publishing a second definition.

Paired differences versus Elo are the match log loss of the candidate minus the Elo log loss. Uncertainty is a grouped resample of calendar months and of competitions. The interval is the 5th to 95th percentile of those resample means. An interval that covers zero is not evidence of a reliable improvement. The interval is not a profit estimate.

## Calibration

Reliability diagrams for the primary, uncalibrated models are written to `services/ml/artifacts/advanced-ml/reports/reliability/`.

A separate temperature-scaling experiment trains without 2022/2023, fits one positive temperature on 2022/2023, and scores 2023/2024. The scaled probabilities are renormalized with a softmax. They are not copied onto the primary model. The experiment reports whether validation log loss and Brier score improve. A gain on that earlier training window is not automatically applied, because the primary model is trained through 2022/2023 and a single scalar is a weak multiclass calibrator. A fuller calibration layer can wait for Phase 5.

## Ablation

Feature groups are scored on the 2023/2024 fixtures with hyperparameters frozen from the variant A search:

- league only
- league plus rest days
- league plus match congestion
- league plus the full schedule (variant B)
- league plus cup performance
- full context (variant C)

The same fixtures are used for every group. A negative difference means a lower log loss than league-only features. The month-block interval says whether that difference stays negative under resampling. The largest feature set is not selected automatically.

The six tuned models in the comparison table may use a different grid point per variant. That table answers a different question from the frozen ablation. Both are reported.

## Feature importance

Built-in gain and a one-repeat permutation importance are computed on development validation only. Permutation importance is the increase in log loss after shuffling one transformed column. A cross-competition sum is the total of those increases for cross-competition columns and their missingness indicators. It is a description of the fitted trees, not a causal claim, and it is sensitive to correlated league ratings and schedule counts.

## How to read a result

A model can beat the historical baseline and still lose to Elo. A model can have a lower development log loss and a worse exposed retrospective log loss. Neither comparison is a yield. Phase 5 should log new fixtures before kickoff before any later season is treated as a final test.
