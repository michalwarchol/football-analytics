# Model training

Training is a read-only pass over the point-in-time dataset. It does not download provider data and it does not update match rows.

```bash
pnpm ml:models:train
pnpm ml:models:evaluate
pnpm ml:models:compare
```

The versioned settings are in `config/model-training.json` (`config_version` `1.0.0`). `--config` selects another file. `--rebuild-dataset` ignores an existing Parquet file and builds again from PostgreSQL.

## Dataset

The default file is `services/ml/data/processed/model-dataset-delay-3h/training_dataset.parquet`. It is built with the Phase 2 builder for Premier League, La Liga, Serie A, Bundesliga, and Ligue 1. The cutoff is 24 hours before kickoff. The result-availability delay is 3 hours and is recorded as an assumption.

The command checks dataset accounting, duplicate match ids, and that the PostgreSQL session is read-only. It compares source table counts before and after the run.

A second build with a 24-hour availability delay is used only as a sensitivity check. It does not choose hyperparameters. See `services/ml/artifacts/reports/availability_sensitivity.json` after a training run.

## Season protocol

When all ten season names from 2016/2017 through 2025/2026 are present, the split is:

| Block | Seasons | Role |
| --- | --- | --- |
| Train | 2016/2017–2022/2023 | Fit candidates |
| Validation | 2023/2024 | Choose parameters |
| Test | 2024/2025–2025/2026 | One evaluation after parameters are frozen |

Rows are assigned by `season_name`, then checked to be chronological and disjoint. A training result must be available, under the assumed delay, before the first cutoff in the next block. The same-kickoff rule from the Elo engine still applies inside a block: a result is not available 24 hours before its own kickoff.

If fewer than eight completed seasons exist, the command shortens the split and writes the reason. One completed season does not produce a performance claim. An ongoing season, using the July 1 rule in `dataset/splits.py`, is left out of the evaluation blocks.

## Parameter search

The search sees training and validation rows only. `select_parameters` has no test argument. The chosen settings are written to `reports/parameter_selection.json` before test metrics are computed.

Default grids:

| Model | Grid |
| --- | --- |
| Historical baseline | smoothing `0.5`, `1`, `2` |
| Elo logistic | inverse L2 strength `C` of `0.1`, `1`, `10` |
| Poisson | penalty `0.05` or `0.5`; yearly decay `0` or `0.5` |
| Dixon–Coles | penalty `0.5`; yearly decay `0` or `0.5`; `rho` estimated |

Elo K-factor and the Elo home-advantage constant stay at the dataset defaults unless `tune_rating_parameters` is set. Turning that on replays Elo inside each candidate. The default file leaves it off, so validation is not used to pick K.

The selection score is validation multiclass log loss, then validation multiclass Brier score. Accuracy is not the selection score.

After selection, each model is refit on training plus validation and saved. Test predictions come from that refit. Validation metrics in the model report come from the pre-refit fit, so the validation block is not inside the parameters that were scored on it.

Poisson and Dixon–Coles are fitted separately in each competition. Team strengths are not shared across leagues. The historical baseline keeps its own counts per competition inside one fit. The Elo logistic map is also fitted per competition.

## Walk-forward

The schedule is fixed in the config: an expanding window with at least four training seasons, then one next season, hyperparameters frozen. Folds do not retune. A later season is not visible to an earlier fold. Predictions keep the original `prediction_cutoff`. This report is separate from the single test evaluation.

## Artifacts

`services/ml/artifacts/` contains:

- `models/<name>/model.json` — parameters, training period, dataset fingerprint, feature schema version, software versions, seed, and the assumed availability delay
- `predictions/` — validation, test, and walk-forward probabilities
- `reports/` — per-model JSON and Markdown, `comparison.json`, reliability SVG files, and the sensitivity report

The directory is gitignored except for `.gitkeep`. Large artifacts are not committed. A saved model can be loaded only as this JSON format.

The random seed is 42. Poisson and Dixon–Coles optimization is deterministic given the rows. The Elo logistic regression uses the seed.

## Reproducibility

Repeat `pnpm ml:models:train` on the same PostgreSQL snapshot and the same config. The dataset fingerprint mixes the source fingerprint with match id, result, and kickoff. Software versions are stored on the artifact. The 3-hour delay remains an assumption even when the run is repeatable.
