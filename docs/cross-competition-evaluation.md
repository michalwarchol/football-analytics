# Cross-competition evaluation

## Phase 3 baseline

Phase 3 ranked models by validation log loss, then Brier score. The published test metrics were not used for that ranking, but they were computed and stored. The 2024/2025 and 2025/2026 block is therefore an exposed test set. New cup variants must not be tuned on it.

The recorded Phase 3 comparison, from `services/ml/artifacts/reports/comparison.json`, is copied to `services/ml/artifacts/cross-competition/phase3-baseline.json` when context training runs. Those files are local artifacts. On the saved comparison the validation block has 1,752 matches and the test block has 3,503. Validation log loss / Brier score: Elo 0.977672 / 0.583493, Dixon–Coles 0.987770 / 0.589265, Poisson 0.989224 / 0.590120, historical baseline 1.076559 / 0.651575. Test log loss / Brier score: Elo 0.992901 / 0.592058, Dixon–Coles 1.003035 / 0.599483, Poisson 1.004671 / 0.600457, historical baseline 1.075157 / 0.650754. These numbers are the league-only baseline. They are not a cup-context result.

## Ablation

`pnpm ml:models:ablation` compares six groups with the same logistic model and the same walk-forward seasons:

1. League Elo difference.
2. League Elo plus cross-competition rest-day difference.
3. Rest days plus congestion.
4. The schedule block.
5. Schedule plus cup performance.
6. Schedule, performance, and experimental cross-competition Elo.

The comparison uses matched fixtures that every group can score. A season-block resample reports a 95 percent interval for the mean log-loss difference. Matches inside a season are not treated as independent. A more complex group is not preferred unless its walk-forward log loss improves.

Primary metrics are multiclass log loss and multiclass Brier score. Accuracy is not the selection metric.

## Current result

No historical cup season has been imported by this phase. The implementation can build the three variants and fit the context models on synthetic fixtures. It has not measured a predictive gain on real cup calendars. `readiness.json` states that explicitly when cup rows are absent.

## Commands

```bash
pnpm ml:dataset:build:cross-competition
pnpm ml:models:train:context
pnpm ml:models:ablation
```

Rebuild the dataset after a cup import before treating the report as evidence.
