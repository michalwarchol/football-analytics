# Prospective monitoring

Monitoring reads the prospective ledger. It does not read the retrospective Phase 3 or Phase 4 ledgers, and it does not declare a winner from a small sample.

```bash
pnpm ml:prospective:evaluate
pnpm ml:prospective:compare
pnpm ml:prospective:distribution
pnpm ml:prospective:report
pnpm ml:prospective:audit
pnpm ml:prospective:health
```

`compare` writes `per-match-evaluation.json`, `per-match-evaluation.csv`, and `per-match-evaluation.parquet` for fixtures where both models have an active on-time `lead-24h` row and an eligible regulation result. `lead-24h-late` and `lead-24h-early` stay out of that sample.

## Policies and lead time

Evaluation is filtered by `policy_name`. A `manual-daily-v1` row never enters the `lead-24h` sample, and a `lead-24h` row never enters the manual sample. XGBoost and Elo are compared only when both have an active on-time row for that same policy on the same fixture. For `manual-daily-v1` the two `created_at` timestamps must also fall within `timestamp_tolerance_seconds` (120). Two active versions of the same model on one fixture are excluded from the paired comparison instead of being mixed.

The manual report records the actual lead-time distribution and these groups:

| Group | Actual lead time |
| --- | --- |
| `6-12h` | 6 hours inclusive to 12 hours exclusive |
| `12-24h` | 12 hours inclusive to 24 hours exclusive |
| `24-36h` | 24 hours inclusive to 36 hours exclusive |
| `36-48h` | 36 hours inclusive to 48 hours inclusive |

A paired log loss is null when there is no shared fixture. It is not reported as zero. Differences in lead time or in the fixture set mean a cross-policy comparison is not fair. The report states that and does not use prospective results to tune either model.

`pnpm daily` writes `daily-evaluation-*.json`, `daily-monitoring-*.json`, and `daily-run-*.json` or `daily-check-*.json`. It also refreshes `upcoming_prediction_opportunities.json`, `shadow_comparison.json`, `daily_execution_summary.json`, and `coupe-de-france.json`. Those files do not replace `latest-monitoring.json` or `latest-evaluation.json`. `pnpm daily:check` does not attach new outcomes.

## Reading a skip

| Category | Usual reason code | Meaning |
| --- | --- | --- |
| `too_early` | `beyond_horizon` | Kickoff is more than 48 hours away |
| `too_close_to_kickoff` | `inside_minimum_lead` | Fewer than 6 hours remain |
| `already_predicted` | `duplicate` | This model version, policy, and kickoff already have a row |
| `invalid_fixture_status` | `status_postponed` and the other status codes | The fixture is not a scheduled target |
| `unsupported_competition` | `outside_target_competitions` | The competition is outside the five leagues |
| `missing_kickoff` | `kickoff_not_instant` | The kickoff is not a timezone-aware instant |
| `missing_required_features` | `MISSING` | The feature row cannot be scored |
| `stale_data` | `STALE` | The fixture fetch is older than the freshness limit |
| `model_artifact_unavailable` | artifact error | The requested model file is missing |
| `other_validation_failure` | `BLOCKED` and anything else | The row failed another check |

A successful run can have a large `too_early` count. That count is not a failure. The upcoming section is the place to see the next window. The individual skipped fixtures are not listed one by one.

The mean of the per-match log loss is the aggregate log loss. The same is true for the multiclass Brier score. Argmax ties resolve toward home, then draw, then away.

## Freshness

Observation freshness and historical provenance answer different questions. Observation freshness says whether the current-season provider refresh completed inside `stale_fetch_hours`. Historical provenance says whether older results used as features have a recorded publication time. `UNVERIFIED` provenance does not mean the current-season file is stale, and a current-season `BLOCKED` gate does not relabel historical rows.

| Stored status | Meaning |
| --- | --- |
| `FRESH` | Kickoff is an instant, the feature schema matches, and used results were observed before the cutoff with known publication times |
| `UNVERIFIED` | Historical provenance is incomplete, or a used observation has no provider publication time |
| `STALE` | The fixture observation used for the row is older than `stale_fetch_hours` |
| `MISSING` | Both teams have no eligible prior sample. Null features stay null |
| `BLOCKED` | The row is not stored |

The daily gate uses a separate report. `freshness.status` of `BLOCKED` means at least one target league has no successful complete synchronization inside the stale window, or the synchronization timestamp is far ahead of the reference clock. `RECENT` means every target league was completely synchronized inside the window. A small negative difference, within 120 seconds, is recorded under `clock_adjustments` and counted as age zero. A larger future timestamp stays in `anomalies` and keeps the gate closed.

`BLOCKED` on the daily execution means the command finished and refused new probabilities. Synchronization can still be `SUCCESS`. The operator summary lists the competitions and the timestamp source. Repeating a paid sync is the next step only when this run did not already validate a response. After a successful sync, inspect the checkpoint before sending another request.

To investigate a future block:

1. Read `freshness.competitions` in the daily report. `timestamp_source` should be `last_successful_complete_sync`.
2. Compare that instant with `lastChangedDataAt`. A large gap means the provider response did not change fixture state.
3. Read the `MATCHES` checkpoint for that competition and the `2026/2027` season. `FAILED` or `PARTIAL` explains a missing success time. The previous success, when one exists, remains on the checkpoint summary.
4. Run `pnpm daily:check` to repeat the gate without a provider call. Run `pnpm data:current:health` for the same clocks.
5. Call `pnpm daily` only when a new validated refresh is actually required.

A safe daily dry run is:

```bash
pnpm daily:check
```

It validates configuration, plans the current season, reads health, and previews eligibility. It does not call FootyStats and it does not insert probabilities.

`UNVERIFIED` on stored rows means older results have no `MatchObservation` or no `publishedAt`. It does not mean the current-season synchronization is missing, and a later fetch is not copied into `publishedAt`. The daily freshness gate does not treat that provenance flag as current-season stale data.

The freshness report separates:

- historical provenance confidence
- latest observation fetch
- current fixture freshness
- recent-result freshness
- feature coverage
- prediction readiness: `READY`, `DEGRADED`, or `BLOCKED`

`block_on_unverified_history` remains false, so historical uncertainty degrades readiness and still allows a row. `block_when_freshness` lists the statuses that skip storage. Add `STALE` there to refuse stale fixtures. `block_on_post_cutoff_observation` refuses a row when the only relevant fetch is after the prediction clock.

## Feature distribution

`pnpm ml:prospective:distribution` writes `feature_reference.json` beside each deployed model version. The reference uses `variant_c_full_context.parquet` filtered to that model's training seasons. For `xgboost_c` `1.0.0` those seasons are 2016/2017 through 2022/2023. For `elo` `1.0.0` the refit also includes 2023/2024. Seasons 2024/2025, 2025/2026, and 2026/2027 are excluded from the reference.

Each numeric feature records sample size, missing rate, mean, standard deviation, and quantiles. Prospective snapshots are compared with that reference.

Population stability index is calculated only when the prospective sample has at least `min_drift_sample` rows (30). Below that, the report says the sample is insufficient. A value outside the reference tails is flagged for investigation. It does not delete or reject the stored forecast.

## Failures

`pnpm ml:prospective:health` writes scheduler health, missed windows, freshness, and production readiness. Sync failures, HTTP 429, authentication failures, and missed windows are appended to `operational-failures.jsonl` when the workflow or health command records them. No external notification service is required.

The dashboard at `/predictions` groups rows by match, prediction policy, and scheduled kickoff. A rescheduled kickoff is a separate card, so the old probabilities stay visible and are not rewritten. Volume and scores are descriptive. Every score names the model, the model version, the policy, and the number of evaluated fixtures.

`GET /api/predictions/fixtures` paginates those groups. `page` starts at 1. `pageSize` is 10, 20, or 50, and the default is 20. The response `total` is the number of matching fixture groups, not the number of prediction rows. `totalPages`, `hasNext`, and `hasPrevious` describe that same count. `totalPredictionRows` is the row count for those groups. One fixture's model versions are never split across pages. Sort values are `kickoff_asc`, `kickoff_desc`, `created_desc`, and `competition`. Upcoming defaults to the soonest kickoff. Results and the full ledger default to the latest kickoff. Equal kickoffs are ordered by match id, then policy.

`view` is `upcoming`, `results`, or `all`. Upcoming keeps postponed fixtures and scheduled or live fixtures whose kickoff is still ahead. A past kickoff that is still stored as scheduled stays in All predictions and in the pending summary. Results keeps finished fixtures. A date without a time is a Europe/Warsaw calendar day, and `to` includes that whole day. A full timestamp is an exact instant. `competitionId`, `matchStatus`, `policy`, `model`, `modelVersion`, and `role` choose which groups qualify. A model, version, or role filter does not remove the other versions from the card. `matchesActiveFilter` marks the rows that satisfied the filter.

`GET /api/predictions/summary` uses the same filters and ignores the page. The dashboard omits `view` and `matchStatus` from that request, so the cards stay on the whole policy while the list changes. `fixtureGroups` counts match, policy, and scheduled kickoff. `uniqueMatches` counts match ids. `predictionRows` counts stored probabilities. `completedFixtures` counts groups with an eligible regulation result. `pendingFixtures` counts groups that are still scheduled, live, or postponed. `fullModelCoverageFixtures` counts groups with active rows for `xgboost_c` 1.0.0, `xgboost_c` 1.1.0, `elo` 1.0.0, and `elo` 1.1.0. A missing version is listed as not stored. It is not filled with a probability.

Cancelled, abandoned, and other ineligible results stay `not_evaluable`. They do not receive a log loss or a Brier score. A finished regulation result shows the score, the H/D/A label, each model's argmax, whether that argmax matches, and the per-match log loss and multiclass Brier score. The Brier score is the sum of squared errors across home, draw, and away. It is not divided by three. Argmax ties resolve toward home, then draw, then away.

Family-level evaluation still requires one active version of each model. When 1.0.0 and 1.1.0 are both stored, that family comparison stays empty and `ambiguous_model_versions` records the fixture. The versions are scored separately. Shadow comparison totals follow the same rule: `completed_fixtures` and `pending_fixtures` are unique fixtures, `comparison_pair_count` is the number of model pairs, and `model_prediction_count` is the number of prediction rows. Calibration counts belong to one model version. The class outcome count plus the other classes equals that version's observations for the pair. It is not multiplied by the number of pairs.

`pnpm ml:prospective:coverage` writes a read-only weekend report for 7–8 November 2026 in Europe/Warsaw. It reads PostgreSQL and does not call FootyStats. The JSON and Markdown files land in `services/ml/artifacts/prospective/reports/`. A fixture with no stored prediction is missing. The report does not invent its result. Timing exclusions use the reference clock, which defaults to the 6 November 2026 23:24 UTC run. Status exclusions are cancelled, abandoned, and postponed fixtures. A kickoff that has passed without an eligible regulation result is pending a provider update already stored in the database.

To investigate a missing prediction, open All predictions, set the policy and the Warsaw dates, and read the card. No row means nothing was stored. A superseded card with a different kickoff means the fixture moved after an earlier prediction. A timing note means the kickoff was outside the 6–48 hour horizon at the reference clock, or the stored row was late.
