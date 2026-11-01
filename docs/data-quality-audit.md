# Data, feature, and model audit

`pnpm audit:all` checks the current PostgreSQL database, the saved dataset variants, and the Phase 3 prediction artifacts. It does not import provider data, retrain models, or update source rows. Partial commands are `pnpm audit:data`, `pnpm audit:features`, and `pnpm audit:models`.

Reports are written to `services/ml/artifacts/audit/`. That directory is the audit output. Dataset parquet files and model artifacts stay where they are. A dataset rebuild, when requested, uses a temporary directory and compares content after sorting by kickoff and match id. Parquet files are not required to be byte-identical.

## Statuses

| Status | Meaning |
| --- | --- |
| `PASS` | The check ran and the invariant held. |
| `WARNING` | Optional data is incomplete, a value needs review, or a limitation is already known. |
| `FAIL` | A critical integrity check failed. The command exits non-zero. |
| `NOT_CHECKED` | The check did not run. It is never reported as `PASS`. A critical `NOT_CHECKED` also exits non-zero. |

Unfinished league matches are expected exclusions. Unknown cup scores are a coverage warning, not a fabricated regulation-time result. A cup replay with its own provider fixture key is not a duplicate match.

## What the audit does not prove

`result_availability_delay_hours` is still an assumption. The default dataset uses three hours, and the sensitivity dataset uses 24 hours. Neither value is a provider publication time. A feature that agrees under the three-hour assumption is not a verified historical publication.

The 2024/2025 and 2025/2026 test metrics are already published. They are not a pristine holdout for Phase 4 tuning. Phase 4 development uses seasons through 2022/2023 for training and 2023/2024 for development validation. The ongoing season is prospective: log the probability vector before kickoff and attach the result only after the match is finished.

`result_availability_delay_hours` was compared at 3, 12, and 24 hours in `services/ml/artifacts/reports/availability_sensitivity_3_12_24.json` when that report has been generated. Those copies live under `services/ml/data/processed/availability-sensitivity/` and do not replace the Phase 3 datasets. None of the three delays is a provider publication time, and the delay is not chosen because a metric moved.

Cancelled, postponed, abandoned, scheduled, and unknown matches do not keep a provider 0-0 as a regulation score. A FootyStats `-1` count is a missing statistic. Expected goals stored beside that sentinel are null on a new import. A finished 0-0 with a real shot count stays a draw.

Phase 4 readiness distinguishes league-only modeling from cross-competition modeling. Incomplete cup history blocks the cross-competition claim even when the league-only track can continue.
