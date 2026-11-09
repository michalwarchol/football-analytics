# Shadow model evaluation

`xgboost_c` `1.0.0` and `elo` `1.0.0` remain the primary models. `xgboost_c` `1.1.0` and `elo` `1.1.0` are shadow candidates. Shadow scoring is off unless it is turned on for a run.

## Enable and disable

`config/prospective.json` keeps `shadow.enabled` false. A normal `pnpm daily` or `pnpm daily:check` scores only the primary versions.

Enable shadow scoring for one manual run:

```bash
pnpm daily:check --shadow
pnpm daily --shadow
```

Or set `shadow.enabled` to true and leave it there until you set it back to false. Either switch uses the same policy, the same creation clock, and the same feature cutoff for every version. It does not install cron or a systemd timer, and it does not promote a model when the run finishes.

Disable shadow scoring by omitting `--shadow` and keeping `shadow.enabled` false. Primary rows already stored are left as they are. Shadow rows already stored are also left as they are.

## What is stored

Each row is still an immutable prospective observation. The identity is match, deployed model version, policy, and scheduled kickoff, so two versions of one model can both exist. `provenance.prediction_role` is `PRIMARY` or `SHADOW`. A shadow row uses the clock time of the run. It is not written for a finished match and it is not backdated. Repeating the run does not overwrite a probability. A changed kickoff inserts a new row and supersedes the previous active row for that same model version and policy.

## Fair comparison

`services/ml/artifacts/prospective/reports/shadow_comparison.json` compares:

- XGBoost `1.0.0` with XGBoost `1.1.0`
- Elo `1.0.0` with Elo `1.1.0`
- XGBoost `1.1.0` with Elo `1.1.0`

A pair is strictly comparable only when both rows are active, on time, on the same policy, created within 120 seconds for `manual-daily-v1`, and, for two versions of the same model family, tied to the same feature snapshot. A same-family snapshot mismatch is a limited comparison and has no strict log loss. XGBoost and Elo do not need identical feature vectors. That cross-family difference is reported on its own and is not called a strict comparison. Another policy never enters the sample.

`completed_fixtures` and `pending_fixtures` count unique fixtures. `comparison_pair_count` counts the configured pairs. `model_prediction_count` counts prediction rows. Those units are not added together. Calibration totals are stored per model version. An outcome count is the number of strictly comparable observations of that class for that version, and the probability sum belongs to the same version.

Log loss and Brier score are null when no completed pair exists. They are not stored as zero. An uncertainty interval is withheld until 30 strictly comparable completed matches exist. Five or ten matches do not establish that a version is better, and nothing in this report promotes a model.

The older XGBoost-versus-Elo report still refuses to mix two active versions of the same model. Use the shadow report for the version comparison.

## Promotion and rollback

Promotion is a separate command and does nothing without `--confirm`:

```bash
pnpm ml:prospective:promote --model xgboost_c --version 1.1.0 --confirm
pnpm ml:prospective:rollback --confirm
```

Promotion writes `services/ml/artifacts/prospective/model-roles.json`. It does not delete `1.0.0`, rewrite probabilities, or change historical evaluation files. Rollback points both primary entries back at `1.0.0`. Until that file exists, prediction keeps using the frozen `1.0.0` deployment.

Do not promote from the first prospective matches. The comparison has to be read first, and the decision has to be explicit.
