# Model evaluation

Evaluation is chronological. Metrics from the validation season choose parameters. Metrics from the test seasons are reported after that choice and are not used to rank models. Accuracy is reported and is not the ranking key.

## Multiclass log loss

For `N` matches and predicted probability `p_i` of the observed class:

```text
log loss = - (1 / N) * sum_i log(p_i)
```

The logarithm is natural. Lower is better. A probability below `1e-15` is clipped only inside this metric, and the number of clipped rows is stored. The model output itself is still required to be a valid distribution before scoring.

## Multiclass Brier score

The multiclass Brier score follows Brier (1950). For classes home win, draw, and away win:

```text
BS = (1 / N) * sum_i sum_k (p_ik - y_ik)^2
```

`y_ik` is 1 for the observed class and 0 for the other two. The sum over classes is not divided by 3. The score lies in `[0, 2]`. Lower is better. This is the mean squared error of the full probability vector, not a binary Brier score on one class. Per-class Brier scores are also stored and are the binary scores for each outcome.

## Other outcome summaries

- Accuracy is the share of matches whose highest probability matches the result. Ties in the probability vector resolve in the order home, draw, away.
- Precision and recall are computed for each class from that same argmax.
- The confusion matrix rows are actual labels and the columns are predicted labels, in order `H`, `D`, `A`.

## Score models

Poisson and Dixon–Coles also report:

- mean absolute error of expected home goals, expected away goals, and total goals, where expected goals come from the normalized score distribution
- root mean squared error of total goals
- exact-score log loss, using the normalized probability of the observed score
- mean captured mass plus tail, which should be 1

Over/under 2.5 and both-teams-to-score probabilities are sums of that distribution, so they are not scored as a separate fitted model.

## Calibration

For each of home win, draw, and away win, predictions are placed in ten fixed bins of width 0.1. Each bin records the count, the mean predicted probability, and the observed frequency. Expected calibration error is the count-weighted absolute gap between those two. Reliability diagrams are written as SVG next to the model report.

The binning does not fit a calibrator and does not change the stored probabilities. Recalibration on the test seasons is intentionally not done.

## Comparison

`reports/comparison.json` ranks models by validation log loss, then validation Brier score, on the intersection of matches every model scored. Each model also keeps metrics on its own sample. If those sample sizes differ, the report says so. Test log loss and test Brier score on the common test matches are shown beside the rank and are not inputs to it.

Per-competition and per-season metrics are included when the segment has at least `minimum_segment_matches` rows (80 in the default config).

## How to read a result

A model can have a better log loss than the historical baseline and still be poorly calibrated. A model can be well calibrated and still be a weak probability model if the log loss is high. Neither number is a profit, a yield, or a recommendation to bet.

Walk-forward metrics use the frozen hyperparameters and a predeclared expanding season window. They are a second view of stability, not a second chance to pick parameters.

Phase 4 gradient-boosted models use these same definitions and the same season roles. Their reports are described in [docs/advanced-model-evaluation.md](docs/advanced-model-evaluation.md).

## Phase 4 periods

| Role | Seasons |
| --- | --- |
| Historical training | 2016/2017 through 2022/2023 |
| Development validation | 2023/2024, plus walk-forward folds inside the historical seasons |
| Previously exposed evaluation | 2024/2025 and 2025/2026 |
| Prospective evaluation | Fixtures that have not been played, including the ongoing season once it is imported |

The exposed seasons stay in the retrospective reports. They are not relabelled as an untouched test. A new final test is a later season whose predictions were logged before kickoff.

## Prediction ledger

`pnpm ml:predictions:export` writes `services/ml/artifacts/predictions/match_predictions.parquet` from the existing JSON prediction files. Each row stores the match id, model name, model version, dataset version, prediction cutoff, evaluation fold, actual result, and the home, draw, and away probabilities. The JSON files and the model parameter files stay in place. Metrics in the model reports can be recomputed from the ledger.

Context-model probabilities are written separately to `services/ml/artifacts/cross-competition/predictions/match_predictions.parquet`. That export does not replace `context_models.json` or `ablation.json`.

## Model inputs

`select_model_inputs` returns the registry columns that are not entirely null or constant. It does not drop those columns from the Parquet dataset. Published points-per-game stays in the dataset as null until a snapshot is `PUBLISHED` with `publishedAt` before the cutoff.
