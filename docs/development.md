# Development

## Prerequisites

- Node.js 22 or newer
- pnpm 10
- Docker with Compose
- uv and Python 3.12 (uv can install 3.12)

The Python tools are installed for the local user by the Astral installer. Add them to the shell if `uv` is not found:

```bash
source "$HOME/.local/bin/env"
```

## First run

```bash
cp .env.example .env
cp apps/web/.env.example apps/web/.env
pnpm install
pnpm db:up
pnpm db:generate
pnpm db:migrate
pnpm db:seed
pnpm --filter @football-analytics/shared build
pnpm --filter @football-analytics/database build
```

`pnpm db:up` starts PostgreSQL and waits until it is healthy. Data is kept in the `football_analytics_pg` volume. `pnpm db:down` stops the container and does not delete that volume. Removing the volume is a manual Docker command and is not provided as an npm script.

## Daily commands

| Command | Purpose |
| --- | --- |
| `pnpm dev` | API on `127.0.0.1:3001` and web on `127.0.0.1:3000` |
| `pnpm build` | Production builds of the shared package, database client, API, and web |
| `pnpm lint` | Typecheck the libraries and API, and ESLint the web app |
| `pnpm typecheck` | Typecheck libraries, API, and web |
| `pnpm test` | API tests against `football_analytics_test`, then pytest |
| `pnpm db:studio` | Prisma Studio |
| `pnpm ml:dataset:build -- --competition "Premier League" --season "2018/2019"` | Read-only point-in-time Parquet dataset |
| `pnpm data:footystats:discover` | Read the documented league list and write a season manifest |
| `pnpm data:footystats:plan` | Print the import plan and request estimate. Does not download matches |
| `pnpm data:footystats:backfill -- --dry-run` | Same plan. This is also the default with no flag |
| `pnpm data:footystats:backfill -- --execute` | Download seasons. Requires `FOOTYSTATS_API_KEY` |
| `pnpm data:coverage:report` | Coverage and provider-quality status from PostgreSQL |
| `pnpm ml:dataset:build:historical -- --competition "Premier League" --country England` | Multi-season dataset for the named competitions |
| `pnpm ml:models:train` | Fit the statistical models in `config/model-training.json` |
| `pnpm ml:models:evaluate` | Recompute metrics from saved predictions |
| `pnpm ml:models:compare` | Print the saved validation ranking |
| `pnpm audit:data` | Read-only database, coverage, and dataset-alignment audit |
| `pnpm audit:features` | Feature recalculation, leakage, and dataset rebuild in a temporary directory |
| `pnpm audit:models` | Saved probabilities, evaluation integrity, and model reload |
| `pnpm audit:all` | Full Phase 3.2 audit and Phase 4 readiness |
| `pnpm data:current:plan` | Plan the 2026/2027 import from local discovery manifests. No provider call |
| `pnpm data:current:sync -- --execute` | Import available current-season competitions. Requires `FOOTYSTATS_API_KEY` |
| `pnpm ml:prospective:freeze` | Copy the frozen XGBoost C and Elo artifacts into a versioned deployment |
| `pnpm ml:prospective:predict` | Dry-run pre-match probabilities. Add `--execute` to store them |
| `pnpm ml:prospective:evaluate` | Attach results and write the prospective evaluation report |
| `pnpm ml:prospective:report` | Write the monitoring report |

Swagger is at [http://127.0.0.1:3001/api/docs](http://127.0.0.1:3001/api/docs).

## Python service

```bash
cd services/ml
uv sync --python 3.12
uv run pytest
uv run uvicorn football_analytics_ml.main:app --host 127.0.0.1 --port 8001
```

Health: [http://127.0.0.1:8001/health](http://127.0.0.1:8001/health).

## Database inspection

```bash
docker compose exec postgres psql -U football -d football_analytics
```

Useful checks:

```sql
SELECT identifier, name FROM "DataSource";
SELECT status, "processedRecords", "insertedRecords", "skippedRecords", "failedRecords"
FROM "DataIngestionRun"
ORDER BY "startedAt" DESC;
```

## Imports

```bash
pnpm data:ingest:footystats:demo
pnpm data:ingest:statsbomb:sample
pnpm data:ingest:statsbomb -- --remote
pnpm data:ingest:statsbomb -- --remote --competition-id 9 --season-id 281
pnpm data:ingest:csv -- --file ./results.csv --mapping ./mapping.json \
  --competition-id E0 --competition-name "Premier League" --country England \
  --season-id E0-2018 --season-name 2018/2019
```

The demo command calls the public FootyStats example key and season `1625`. It is safe to run again. An authenticated FootyStats import is:

```bash
pnpm data:ingest:footystats -- \
  --season-id SEASON_ID \
  --competition-id premier-league \
  --competition-name "Premier League" \
  --country England \
  --season-name 2018/2019
```

`FOOTYSTATS_API_KEY` must be set. The command will not start a large multi-season download by itself. Use `pnpm data:footystats:backfill` for that plan, and pass `--execute` only when the key is a real subscription key. See [historical data acquisition](historical-data-acquisition.md).

A CSV mapping file looks like:

```json
{
  "date": "Date",
  "homeTeam": "HomeTeam",
  "awayTeam": "AwayTeam",
  "homeGoals": "FTHG",
  "awayGoals": "FTAG"
}
```

Ingestion history is visible at `GET /api/ingestion-runs` and on the Data sources page. There is no HTTP endpoint that starts an import.
