# Cross-competition models

Phase 3 artifacts under `services/ml/artifacts/models` and `services/ml/artifacts/reports` stay in place. Context training writes only to `services/ml/artifacts/cross-competition`.

## What changed

| Model | Phase 3 behavior | Phase 3.1 addition |
| --- | --- | --- |
| Historical baseline | Unchanged reference | Not refit on cup features |
| Elo probability model | League Elo difference only | Unchanged. A separate `context_logistic` model can add rest and congestion |
| Poisson | Attack, defense, home advantage | Unchanged. `context_poisson` estimates extra log-rate coefficients from training rows |
| Dixon–Coles | Low-score correction | Unchanged. `context_dixon_coles` applies that correction to context-adjusted rates when the tau weights stay positive |

`context_logistic` is L2-regularized multinomial logistic regression. The three probabilities are one softmax. Training standardizes covariates using the training rows only. A null covariate is not replaced with zero; that match is omitted from the fit and cannot be scored by this model.

`context_poisson` first fits the original Poisson team strengths. It then estimates one home coefficient and one away coefficient per covariate, with the team strengths held fixed and an L2 penalty. No fatigue percentage is hard-coded.

`context_dixon_coles` fits the original Dixon–Coles model, then attempts the same covariate step. If a shifted rate makes a 0-0, 0-1, 1-0, or 1-1 tau weight negative, the covariate step is discarded and predictions use the unadjusted Dixon–Coles rates. `context_applied` records which path was used.

## Training

```bash
pnpm ml:models:train:context
pnpm ml:models:ablation
```

Configuration is `services/ml/config/cross-competition-training.json`.

Walk-forward validation chooses nothing from the final test block. The regularization value is fixed. The seasons 2024/2025 and 2025/2026 were already scored in Phase 3, so they are an exposed holdout and are excluded from this development fit.

If the dataset contains no cup matches, the command writes `readiness.json` and does not publish a comparison. That is not evidence that cup context helps or hurts.

## Phase 4

Phase 4 can add a tree model on variant B or C. It should keep the same targets, cutoff, and walk-forward split, and it should not retune on the exposed 2024/2025 and 2025/2026 block. Cup rows with `UNKNOWN` scores can remain schedule context and should stay out of goal-rate labels.
