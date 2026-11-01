# Architecture

Football Analytics is a private, single-user workspace for pre-match football data. Phase 1 stores data, checks it, and shows it. Phase 2 builds a point-in-time training table in `services/ml`. It does not train models or recommend bets.

## Applications

| Path | Role |
| --- | --- |
| `apps/web` | Next.js dashboard. Reads the API from the browser. |
| `apps/api` | NestJS REST API, ingestion commands, and provider adapters. |
| `packages/database` | Prisma schema, generated client, and seed. |
| `packages/shared` | Response types shared by the API and the dashboard. |
| `services/ml` | Read-only dataset builder and a FastAPI health process. Models are not served. |

PostgreSQL runs in Docker and is bound to `127.0.0.1:5433`. The TypeScript apps and the Python service run on the host, also on localhost.

## Ingestion flow

1. A provider client fetches or reads a source document.
2. A normalizer validates records and converts them into competitions, seasons, teams, matches, statistics, odds, and point-in-time snapshots.
3. `persistNormalizedDataset` writes rows idempotently and stores an ingestion run.
4. The original payload is stored as a `RawProviderRecord` keyed by checksum.
5. A multi-season backfill repeats that path per season and records a `HistoricalImportCheckpoint`. A checkpoint is complete only after every page was fetched and the persisted rows were checked. See [bulk ingestion](bulk-ingestion.md).

Providers do not have to support every entity. FootyStats discovery uses the documented `/league-list` route. Match import still uses `/league-matches` only. Teams and the season are derived from that response plus the competition context supplied by the command, because the documented match payload does not include a stable competition name. `/league-list` also has no separate competition id. Season ids are copied from `season.id`.

The default backfill is a dry run. `pnpm data:footystats:backfill -- --execute` is required before any multi-season download, and it requires `FOOTYSTATS_API_KEY`. The commands are listed in [historical data acquisition](historical-data-acquisition.md).

## Time

These timestamps mean different things and must not be substituted for each other:

| Field | Meaning |
| --- | --- |
| `Match.kickoffTime` | When the match starts, at the precision in `kickoffPrecision`. |
| `Match.createdAt` | When this database first stored the match. |
| `RawProviderRecord.fetchedAt` | When this application retrieved the payload. |
| `RawProviderRecord.sourceUpdatedAt` | When the provider said the record was updated, if the payload includes it. |
| `OddsSnapshot.capturedAt` | When the price was observed. |
| `OddsSnapshot.timingKnown` | False when the provider did not supply a capture time. |
| `TeamStatisticsSnapshot.asOf` | The instant the statistics describe. Not a publication time. |
| `TeamStatisticsSnapshot.periodStart` / `periodEnd` | The window the statistics describe, when the source provides it. |
| `TeamStatisticsSnapshot.publishedAt` | When the source published the statistics. Null when that time is unknown. |
| `TeamStatisticsSnapshot.fetchedAt` | When this application first stored the snapshot. |
| `TeamStatisticsSnapshot.availability` | `PUBLISHED`, `UNKNOWN`, or `RECONSTRUCTED`. |
| `PlayerAvailability.observedAt` | When the availability information became known. |
| `PlayerAvailability.effectiveFrom` | When the absence applies. |

`DATE_ONLY` kickoffs are stored at `00:00:00Z`. `CLOCK_WITHOUT_ZONE` stores the provider clock with a zero UTC offset because the source did not include a zone. Neither value is a confirmed instant. Feature code must test `kickoffPrecision = INSTANT` before using `kickoffTime` as a cutoff. The rules are written up in [historical data integrity](historical-data-integrity.md).

## Leakage

A future training row for a match may use only information known before the prediction cutoff, which for a pre-match prediction is at or before kickoff.

Allowed examples, once they are built from earlier matches only:

- previous results
- team snapshots with `availability = PUBLISHED`, `publishedAt` before the cutoff, and `asOf` before the cutoff
- odds whose `timingKnown` is true and whose `capturedAt` is before the cutoff
- availability rows whose `observedAt` is before the cutoff
- a cutoff taken from `kickoffTime` only when `kickoffPrecision` is `INSTANT`

Not allowed:

- `MatchStatistics` of the match being predicted
- odds with `timingKnown = false` (the stored FootyStats prices, including 1X2, totals, and both-teams-to-score)
- snapshots with `availability` of `UNKNOWN` or `RECONSTRUCTED`, even when `asOf` is before the cutoff
- a null `publishedAt` treated as if it were `asOf` or `fetchedAt`
- `DATE_ONLY` or `CLOCK_WITHOUT_ZONE` kickoffs used as verified UTC instants
- a season-total table computed after the season finished
- a player's current club or status treated as if it were known in the past

Match statistics describe the completed match. They can be used only as the target, or as inputs derived from earlier matches.

Positive expected value, once it is calculated in a later phase, will not be treated as guaranteed profit. A probability is an estimate.

## Dataset builder

`pnpm ml:dataset:build` reads PostgreSQL through SQLAlchemy in a read-only session and writes Parquet under `services/ml/data/processed/`. `pnpm ml:dataset:build:historical` uses the same builder for several competitions and writes under `services/ml/data/processed/historical/`. The builder is described in [feature engineering](feature-engineering.md) and [historical datasets](historical-datasets.md). Coverage of imported rows is a separate report: [data coverage](data-coverage.md).

Model, backtesting, and evaluation packages are still empty. Models wait until more than one season is stored and until preprocessing is fitted on training rows only.
