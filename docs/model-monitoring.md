# Model monitoring

Monitoring reads the prospective ledger and writes JSON under `services/ml/artifacts/prospective/reports/`. Those files are local artifacts. They are not a betting log.

```bash
pnpm ml:prospective:evaluate
pnpm ml:prospective:report
```

`evaluate` attaches `ProspectiveOutcome` rows from the current match table, then scores stored predictions. `report` writes the monitoring summary. The API exposes the same prospective counts at `GET /api/predictions/evaluation`.

## What is counted

- Prediction volume by model, league, freshness, and timing.
- Pending, excluded, and completed matches.
- Multiclass log loss and multiclass Brier score.
- Accuracy and class counts.
- Home-win calibration bins.
- Probability rows that are non-finite, outside `[0, 1]`, or do not sum to 1.
- Feature-mean gaps against `variant_c_full_context.parquet` when that file exists and at least five current snapshots are available. A gap larger than two reference standard deviations is listed. It is a diagnostic, not a causal claim.

The default evaluation policy is `lead-24h`. Late and early policies are omitted from that sample. XGBoost C and Elo are compared only on matches where both have an active on-time row and an eligible result.

## Freshness

| Status | Meaning |
| --- | --- |
| `FRESH` | Kickoff is an instant, required columns exist, and used results were observed before the cutoff with known publication times |
| `UNVERIFIED` | A used result has no observation, or a used observation has no publication time |
| `STALE` | The fixture fetch is older than `stale_fetch_hours` |
| `MISSING` | Both teams have no eligible prior sample. Feature nulls stay null |
| `BLOCKED` | The row is not stored. Causes include a non-instant kickoff, a schema mismatch, or `block_on_unverified_history` |

`block_on_unverified_history` is false in `config/prospective.json`, so historical rows that predate `MatchObservation` still allow a prediction and mark it `UNVERIFIED`.

## Scheduling

`scheduler_enabled` is false. `pnpm ml:prospective:schedule` prints the manual order and exits. After the dry run, the explicit import, and a stored prediction have been checked by hand, set `scheduler_enabled` to true and call `pnpm ml:prospective:schedule --once` from cron. That command still does not call FootyStats. Current-season sync stays `pnpm data:current:sync --execute`. See `docs/prospective-automation.md`.

Do not read a small completed sample as evidence that one model is superior.
