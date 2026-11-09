# Prospective operations

Phase 5.1 runs the prospective ledger as an explicit workflow. A probability is not a guaranteed result, and this application does not place bets.

The stored models remain `xgboost_c` `1.0.0` and `elo` `1.0.0`. Reports under `services/ml/artifacts/prospective/reports/` are local artifacts. They do not replace the immutable prediction rows.

## Manual daily run

The private single-user workflow is `pnpm daily`. It does not install cron jobs or systemd timers, and it does not start a background service. `scheduler_enabled` stays false. Run it when you want a refresh.

```bash
pnpm daily:check
pnpm daily
```

`pnpm daily:check` is a dry run. It checks configuration, reports whether `FOOTYSTATS_API_KEY` is present without printing it, builds the current-season plan, reads ingestion health, and previews `manual-daily-v1` candidates. It does not call FootyStats and it does not insert probabilities.

`pnpm daily` performs the same checks and then runs the paid synchronization. Prediction generation runs only after that synchronization succeeds and each target league has a successful complete synchronization inside `manual_daily.stale_fetch_hours`. A failed sync, a stale synchronization, or a missing model artifact stops new predictions. Zero eligible fixtures is a successful prediction step with `predictions_generated` equal to 0. The stale threshold stays 48 hours. It is not raised to force a blocked run through.

The command holds `services/ml/artifacts/prospective/reports/.daily.lock` and the existing workflow lock. A second run exits instead of overlapping. Previous probability rows stay immutable. The same fixture, model version, policy, and scheduled kickoff is skipped. A changed kickoff inserts a new row and supersedes the previous active row for that policy.

Execution order:

1. Check configuration.
2. Validate API credentials without exposing them.
3. Generate the current-season synchronization plan.
4. Synchronize the configured current leagues and cups (`pnpm data:current:sync --execute` only on `pnpm daily`).
5. Update fixtures, results, and statistics in that same sync. `config/current-season.json` already requests match and team statistics.
6. Check ingestion health.
7. Check prediction freshness for the five domestic leagues.
8. Identify eligible upcoming matches.
9. Generate and save `manual-daily-v1` predictions for `xgboost_c` and `elo`.
10. Associate completed regulation results with prior predictions.
11. Calculate evaluation metrics for that policy.
12. Write monitoring JSON. Timestamped files are kept. `latest-monitoring.json` from the `lead-24h` report command is not replaced.
13. Print one JSON summary.

`matches_completed` is the change in stored league matches whose status is `FINISHED` between the health read before sync and the health read after it. `api_requests_made`, `fixtures_added`, and `fixtures_updated` come from the sync report. A missing count stays null.

The summary distinguishes `synchronization.status` from `predictions.status`. Provider failures are labeled `api_rate_limit`, `footystats_authentication`, `provider_downtime`, or `database_connection` when the message identifies them. The process exits 2 for configuration or credentials, 1 for an operational block, and 0 when the run finishes, including a run with no eligible match.

The top-level `status` is the execution lifecycle: `RUNNING` while the command is inside the lock, then exactly one of `COMPLETED`, `BLOCKED`, or `FAILED`. `report_state` is `intermediate` until that final value is written. A run that synchronizes successfully and then stops because the freshness gate refuses predictions is `BLOCKED`: synchronization stage `SUCCESS`, prediction stage `BLOCKED`. A failed provider call, a prediction exception, a configuration error, or an overlapping lock is `FAILED`. The final JSON file is replaced atomically. An in-progress snapshot is not left as the final report.

`BLOCKED` means new probabilities were not stored because a safety check failed. It does not mean the provider call failed. The freshness section names the competitions, the timestamp source, and the age. When synchronization in the same run already succeeded, the next recommendation is to inspect those timestamps. It does not tell the operator to repeat `pnpm daily` solely to buy another provider request. A check that never called the provider can still recommend `pnpm daily` when the last complete synchronization is outside the window.

The same summary includes `upcoming_prediction_opportunities`, `next_recommended_manual_run`, and `coupe_de_france`. The upcoming section lists the next ten scheduled target-league fixtures that have an instant kickoff, with the eligibility window `kickoff - 48 hours` through `kickoff - 6 hours`. Times are UTC and Europe/Warsaw. Postponed fixtures are listed separately and are not prediction targets. A finished, cancelled, or dateless fixture is counted in `excluded_counts` instead of being shown as a target. The recommendation says when a manual `pnpm daily` is useful. It does not start a timer, and one run does not cover fixtures whose windows open later.

`skipped_prediction_reasons` keeps the original codes, including `beyond_horizon`. `skipped_prediction_categories` groups those codes as too early, too close to kickoff, already predicted, invalid status, unsupported competition, missing kickoff, missing features, stale data, missing artifact, or another validation failure. A normal exclusion is not an operational error. Zero generated predictions can still be a successful run.

Shadow scoring stays off. `pnpm daily --shadow` also scores `xgboost_c` `1.1.0` and `elo` `1.1.0` when those artifacts exist. The procedure is in [shadow model evaluation](shadow-model-evaluation.md). The refit that creates those artifacts is in [production model refit](production-model-refit.md).

## Coupe de France

The competition is in the catalog and in `config/current-season.json`. The current cup discovery manifest matches it, and historical seasons have provider ids. The 2026/2027 row is `UNAVAILABLE` because the provider response did not include a season id. No id was invented and the competition was not added to the request set. That is why a sync of the available leagues and cups can report 13 competitions while the config lists Coupe de France. Cross-competition features are unchanged. A later discovery run is required before the cup can be synchronized. Do not type in a season id by hand.

Cups in `config/current-season.json` are synchronized for context when the manifest marks them available. `manual-daily-v1` stores probabilities only for the five domestic leagues named in `config/prospective.json`.

## Policies

`GET /api/predictions/fixtures` and `GET /api/predictions/summary` read the ledger. They do not insert probabilities and they do not call FootyStats. Pagination, filters, and the difference between a fixture group and a prediction row are described in [prospective monitoring](prospective-monitoring.md).

`pnpm ml:prospective:coverage` reports which target-league fixtures in a Warsaw date window have stored predictions and eligible results. The default window is 7–8 November 2026 and the default reference clock is 6 November 2026 23:24 UTC. The command only reads the database.

`lead-24h` is unchanged. A row with that policy was created inside the configured window around 24 hours before the scheduled kickoff. `pnpm ml:prospective:predict` still uses that policy unless `--policy manual-daily-v1` is passed.

`manual-daily-v1` is the manual horizon:

- Kickoff is an instant between 6 and 48 hours after the real creation clock.
- The competition is one of the five target leagues.
- The match is `SCHEDULED`. Postponed, cancelled, and abandoned matches are skipped.
- Features can be generated. The feature cutoff is the creation clock, so later observations are not used.
- Freshness is not `BLOCKED` or `STALE`.
- Creation time, actual lead time, policy name, model name, model version, feature fingerprint, and freshness are stored on the row.
- The policy name is `manual-daily-v1`. It is not relabeled `lead-24h`.
- Nothing is stored at or after kickoff, and the creation timestamp is not backdated.

Configuration lives in `manual_daily` inside `config/prospective.json`: horizon, target competitions, the current-season sync file, freshness limit, model versions, JSON logging with credential redaction, and the duplicate key. The API request scope remains `config/current-season.json`. `GET /api/predictions/opportunities` reads the next manual windows. `GET /api/predictions/evaluation?policy=manual-daily-v1` reads the existing evaluation route.

## Workflow

The explicit order is:

1. Check the current-season plan without calling FootyStats.
2. Read ingestion health from the database.
3. Synchronize the ongoing season only when you pass `--execute` to the sync command.
4. Confirm the last successful complete synchronization for each target league is inside `stale_fetch_hours`. The time of the last changed fixture is a separate clock and does not open the gate.
5. Discover league fixtures whose kickoff is an instant.
6. Build point-in-time features. Missing values stay null.
7. Score `xgboost_c` and `elo`.
8. Insert probabilities. Creation time is the clock. A duplicate policy and kickoff is skipped.
9. Attach finished regulation results.
10. Score the `lead-24h` sample.
11. Write monitoring, comparison, freshness, and distribution reports.

`pnpm ml:prospective:workflow` remains the `lead-24h` dry run. It takes a file lock at `services/ml/artifacts/prospective/reports/.workflow.lock` and does not call FootyStats. `--execute` stores `lead-24h` predictions only when the latest current-season fetch is recent. `--include-sync` does not call the provider from this process. The manual daily command is the path that calls sync, and it does so as `pnpm data:current:sync --execute` before the horizon policy.

A failed step appends `operational-failures.jsonl`. Stored probabilities are not edited to repair a later failure.

## Evaluation policy

`pnpm ml:prospective:evaluate`, `pnpm ml:prospective:report`, and `pnpm ml:prospective:compare` default to `lead-24h`. That default is why an evaluation file can show five completed matches and a large `other_policy` count while `manual-daily-v1` rows sit in the same database. `other_policy` counts prediction rows, not fixtures, and it is not a model failure. The report names those rows in `excluded_by_policy`.

Score the operational ledger explicitly:

```bash
pnpm ml:prospective:evaluate -- --policy manual-daily-v1
pnpm ml:prospective:compare -- --policy manual-daily-v1
pnpm ml:prospective:coverage -- --policy manual-daily-v1
```

The extra `--` is the pnpm separator. Compare writes `per-match-evaluation-<policy>.json` and `shadow_comparison-<policy>.json`. `shadow_comparison.json` is replaced only when the policy is `manual-daily-v1`, which is also the file `pnpm daily` refreshes. `latest-evaluation.json` from a bare evaluate command remains the `lead-24h` report. The dashboard fixture list defaults to `manual-daily-v1` and reads the database. `GET /api/predictions/evaluation` still defaults to `lead-24h` unless `policy` is set.

`pnpm ml:prospective:coverage` is read-only. Its default window is 7–8 November 2026 in Europe/Warsaw and its default policy is `manual-daily-v1`. Fixture counts are unique matches. Model log loss is omitted when the stored rows have no probabilities or no eligible regulation result.

## Commands

```bash
pnpm data:current:plan
pnpm data:current:health
pnpm data:current:sync --execute
pnpm ml:prospective:freeze
pnpm ml:prospective:predict
pnpm ml:prospective:predict --execute
pnpm ml:prospective:evaluate -- --policy lead-24h
pnpm ml:prospective:evaluate -- --policy manual-daily-v1
pnpm ml:prospective:compare -- --policy manual-daily-v1
pnpm ml:prospective:distribution
pnpm ml:prospective:report -- --policy manual-daily-v1
pnpm ml:prospective:audit
pnpm ml:prospective:coverage -- --policy manual-daily-v1
pnpm ml:prospective:health
pnpm ml:prospective:workflow
pnpm ml:prospective:refit
```

`predict` without `--execute` does not write the ledger. `audit` and `health` do not rewrite predictions or results.

## Freshness timestamps

These clocks are not interchangeable:

| Clock | Meaning |
| --- | --- |
| Provider request time | When this process started a league-matches fetch |
| Validated response time | `fetchedAt` on a response that passed pagination and envelope checks |
| Last successful complete synchronization | Checkpoint time after every required page was persisted and completion checks passed |
| Last changed fixture or statistic | Last time a stored match state or statistic value changed |
| First observed | `MatchObservation.firstObservedAt`, the insert clock of that state. It is not rewritten |
| Provider publication time | `publishedAt` only when the provider supplied one. It is never copied from `fetchedAt` |
| Historical provenance | `UNVERIFIED` when an older result has no observation or publication time. It is not current-season staleness |

A competition is freshly checked when its current-season checkpoints for that provider season finish `COMPLETED`, even if zero fixtures were inserted or updated. The gate reads `lastSuccessfulCompleteSyncAt`. A changed-data timestamp can stay days older. That is expected when the provider returned the same scores and kickoffs.

A response is not successful when it is empty, rejected, paginated incompletely, or ends in HTTP 429 or another provider error. Those attempts keep `FAILED` or `PARTIAL`. They do not replace the previous successful timestamps. `completedAt` on a failed checkpoint is only the time the attempt stopped. Cached payload bytes are not a new fetch unless this process validated a new response.

`pnpm daily:check` is the safe dry run. It does not call FootyStats. `pnpm data:current:health` reads the same checkpoint clocks and does not call the provider either.

If a later run is `BLOCKED` after `synchronization.status` is `succeeded`, compare `freshness.competitions` with `HistoricalImportCheckpoint` for season `2026/2027` and category `MATCHES`. Use `lastSuccessfulCompleteSyncAt` when the summary has it, otherwise `completedAt` only while `status` is `COMPLETED`. Do not treat `MAX(MatchObservation.fetchedAt)` as the synchronization time: an unchanged state fingerprint does not insert a new observation. A negative age of a few seconds is clock ordering around the workflow start. An age of hours in the future is clock skew and still blocks prediction.

## Recovery

After downtime:

- Run `pnpm data:current:health` and, when you intend to spend API quota, `pnpm data:current:sync --execute`.
- Run `pnpm ml:prospective:health`.
- A fixture whose 24-hour window closed with no on-time row is `MISSED` when the fixture was already observed before the window ended.
- A fixture first stored after the window ended is `DISCOVERED_LATE`.
- Do not pass a backdated timestamp and do not pass `--allow-late` to manufacture an on-time row.
- An interrupted sync leaves a `PARTIAL` or `FAILED` checkpoint. The next explicit sync resumes that season. A `COMPLETED` checkpoint for an older season is a different season id and does not block `2026/2027`.

## What the first five matches showed

The November 2, 2026 cohort is five finished league matches and ten on-time `lead-24h` rows. Elo argmax accuracy on that cohort is 0 because each Elo vector's largest probability is a different class from the regulation result. The label is home goals compared with away goals. XGBoost is correct on one home win and one away win in the same column order, so the result is not a swapped home/away encoding. Five matches do not establish that one model is better.
