# Model deployment

Prospective scoring uses two frozen models. Neither is declared the better model.

| Name | Source | Training rows | Hyperparameters |
| --- | --- | --- | --- |
| `xgboost_c` `1.0.0` | `services/ml/artifacts/advanced-ml/models/xgboost_C` | 2016/2017–2022/2023 | `config/prospective.json` |
| `elo` `1.0.0` | `services/ml/artifacts/models/elo_baseline/model.json` | Selection on 2016/2017–2022/2023. Refit also includes 2023/2024. | `regularization_c` 10, Elo K 20, home advantage 100 |

2024/2025 and 2025/2026 are not in either fit. Freeze checks that list and refuses an artifact that contains them. It also refuses to replace an existing deployment version when the source file hash changes. A later fit needs a new `deployment_version` and a new directory under `services/ml/artifacts/prospective/`.

```bash
pnpm ml:prospective:freeze
```

The command copies `model.json` and, for XGBoost, `metadata.json`. It does not train, and it does not write into `services/ml/artifacts/models`, `services/ml/artifacts/advanced-ml`, or the other Phase 3 directories. `deployment.json` records both fingerprints, the training period, and `"retrained": false`.

`DeployedModel` stores the same version in PostgreSQL the first time `pnpm ml:prospective:predict --execute` runs. If that row already exists with a different artifact fingerprint, the insert is refused.

XGBoost C reads dataset C columns through the saved preprocessor. Column order is the order stored in the booster metadata. A missing column aborts that prediction. Null inputs stay null; the booster uses its native missing split. Elo reads `elo_difference` from the same league feature row and the logistic weights for that competition id.

Development validation log loss from the XGBoost C metadata is retrospective. It is not a prospective result.

## Later refit

`pnpm ml:prospective:refit` writes `production-refit-plan.json` and does not train. Version `1.0.0` stays in place. A later fit must use a new version such as `1.1.0`, the hyperparameters already stored in `config/prospective.json`, and a new dataset fingerprint.

The planned training range is 2016/2017 through 2025/2026. Hyperparameters are not searched again on 2024/2025 or 2025/2026. Those seasons were the exposed retrospective block. The 2026/2027 season is not training data. Rows are eligible only when their availability timestamp is before the training cutoff.

Shadow scoring, if a future version exists, stores a new prospective row with that version and the actual creation time. It does not replace a `1.0.0` probability and it does not relabel a retrospective ledger row as prospective.
