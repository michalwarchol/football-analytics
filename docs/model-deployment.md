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

`DeployedModel` stores the same version in PostgreSQL the first time `pnpm ml:prospective:predict -- --execute` runs. If that row already exists with a different artifact fingerprint, the insert is refused.

XGBoost C reads dataset C columns through the saved preprocessor. Column order is the order stored in the booster metadata. A missing column aborts that prediction. Null inputs stay null; the booster uses its native missing split. Elo reads `elo_difference` from the same league feature row and the logistic weights for that competition id.

Development validation log loss from the XGBoost C metadata is retrospective. It is not a prospective result.
