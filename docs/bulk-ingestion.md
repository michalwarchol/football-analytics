# Bulk ingestion

The historical backfill reuses the FootyStats client, the league-matches normalizer, and `persistNormalizedDataset`. It adds a plan, checkpoints, and a stop rule. It does not add a second copy of match persistence.

## Request behaviour

`FootyStatsClient` calls the documented host `https://api.football-data-api.com`.

| Endpoint | Use |
| --- | --- |
| `GET /league-list` | Season discovery. Paginated with `page` when `pager.max_page` is greater than 1. |
| `GET /league-matches` | One season. Query parameters are `key`, `season_id`, `page`, and `max_per_page`. |

The client validates the documented envelope: `success`, `data`, and the optional `pager`. `success: false` is an error. The response is not rewritten to fill absent fields.

Paging stops at 100 pages and raises if the provider still reports a later page. A season is not marked complete in that case.

Requests start at least `minIntervalMs` apart. `maxConcurrency` limits how many are in flight. The default is one request at a time and 350 milliseconds between starts. Each attempt times out at `timeoutMs` (default 20 seconds).

HTTP 429 and HTTP 5xx are retried up to `maxRetries` with exponential backoff (`400ms`, `800ms`, `1600ms`, ...). A `Retry-After` header replaces that delay. HTTP 401 and 403 are not retried. Any other HTTP 4xx is not retried. After a 429 is exhausted, or after an authentication error, the batch stops. Other season failures are recorded and the next season still runs.

The API key stays in the query string required by the provider. Logs and thrown messages redact `key=`. The key is not written to the manifest, the plan, or the coverage report.

## Checkpoints

`HistoricalImportCheckpoint` is unique on data source, competition key, provider season id, category, and configuration fingerprint. The categories that share one `/league-matches` download are `MATCHES`, `MATCH_STATISTICS`, `TEAM_STATISTICS`, and `ODDS`, depending on the include flags. `PLAYER_STATISTICS` is reserved and is not requested.

The fingerprint covers the provider, the competition list, the season range, and the include flags. A timeout or concurrency change does not invalidate a completed season. Turning odds off does, because that is a different selection.

`HistoricalImportAttempt` keeps every try, including failures that a later resume replaces with `COMPLETED`.

A checkpoint becomes `COMPLETED` only when:

- the fetched page count equals `pager.max_page` when that value was present
- the normalized match count equals `pager.total_results` when that value was present
- at least one match was normalized
- no record was rejected
- persistence returned `SUCCEEDED` with no failed records
- the number of stored matches for that provider season id equals the normalized count

`pagesCompleted` stays 0 unless that whole check passes. A season with some pages left, or with rejected records, stays `PARTIAL` or `FAILED`.

Resume skips seasons whose requested categories are all `COMPLETED` for the same fingerprint. Anything else is fetched again. Persistence is idempotent, so the second download updates a rescheduled kickoff instead of inserting another match. Completed seasons are not polled for later reschedules. Clear that assumption by leaving the checkpoint at `PARTIAL` only through a failed or interrupted run; there is no separate refresh command.

Ctrl+C aborts before the next season. A download that has not passed the completion check is not marked `COMPLETED`.

## Idempotency that already existed

These rules are unchanged and the bulk path uses them:

- provider team ids are not merged because the names match
- a second mapping of the same provider id to a different team is a conflict
- match identity is season plus home team plus away team, so a new kickoff updates the row
- odds and team snapshots are insert-only
- missing statistics stay null
- odds without a provider capture time keep `timingKnown = false`

## Safe operation

```bash
pnpm data:footystats:discover
pnpm data:footystats:plan
pnpm data:footystats:backfill -- --dry-run
pnpm data:footystats:backfill -- --execute
pnpm data:coverage:report
```

The backfill defaults to dry-run. `--execute` is the only switch that calls `/league-matches`, and it refuses to run when `FOOTYSTATS_API_KEY` is empty. The example key is only used for discovery and for the existing single-season demonstration command.
