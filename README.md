# Football Analytics

Private, local workspace for pre-match football data. Phase 1 stores matches. Phase 2 builds a point-in-time historical training table. Phase 3 fits statistical pre-match probabilities and scores them chronologically. The application does not place bets or treat a probability as a certain result.

## Architecture

The Next.js dashboard reads a NestJS API. The API reads PostgreSQL through Prisma 7 and the `pg` driver adapter. Ingestion commands in the API normalize provider data and keep the raw payload. A FastAPI service is present for later dataset and model work.

Details are in [docs/architecture.md](docs/architecture.md), [docs/database.md](docs/database.md), [docs/data-sources.md](docs/data-sources.md), [docs/feature-engineering.md](docs/feature-engineering.md), [docs/historical-datasets.md](docs/historical-datasets.md), [docs/historical-data-acquisition.md](docs/historical-data-acquisition.md), [docs/data-coverage.md](docs/data-coverage.md), [docs/statistical-models.md](docs/statistical-models.md), [docs/model-training.md](docs/model-training.md), [docs/model-evaluation.md](docs/model-evaluation.md), [docs/cross-competition-data.md](docs/cross-competition-data.md), [docs/cross-competition-features.md](docs/cross-competition-features.md), [docs/cross-competition-models.md](docs/cross-competition-models.md), [docs/cross-competition-evaluation.md](docs/cross-competition-evaluation.md), [docs/advanced-machine-learning.md](docs/advanced-machine-learning.md), [docs/advanced-model-evaluation.md](docs/advanced-model-evaluation.md), [docs/prospective-predictions.md](docs/prospective-predictions.md), [docs/model-deployment.md](docs/model-deployment.md), and [docs/model-monitoring.md](docs/model-monitoring.md).

```text
apps/web                 Next.js dashboard
apps/api                 NestJS API and import commands
packages/database        Prisma schema, migrations, seed
packages/shared          Shared response types
services/ml              FastAPI foundation
infrastructure/docker    Postgres init SQL
```

## Stack

- pnpm workspaces, TypeScript, ESLint, Prettier
- Next.js, React, Tailwind CSS, TanStack Query
- NestJS, class-validator, Swagger
- PostgreSQL 17, Prisma 7, `@prisma/adapter-pg`
- Python 3.12, uv, FastAPI, pandas, NumPy, scikit-learn, XGBoost, LightGBM, pytest
- Docker Compose for Postgres only

## Prerequisites

Node.js 22+, pnpm 10, Docker, and [uv](https://docs.astral.sh/uv/). If `uv` was installed for your user, run `source "$HOME/.local/bin/env"` when the command is not on `PATH`.

## Setup

```bash
cp .env.example .env
cp apps/web/.env.example apps/web/.env
pnpm install
pnpm db:up
pnpm db:migrate
pnpm db:seed
```

Generate the Prisma client before migrating a fresh checkout:

```bash
pnpm db:generate
pnpm db:migrate
pnpm db:seed
```

Ports, bound to localhost:

| Service | URL |
| --- | --- |
| Web | http://127.0.0.1:3000 |
| API | http://127.0.0.1:3001 |
| API docs | http://127.0.0.1:3001/api/docs |
| Python | http://127.0.0.1:8001 |
| Postgres | 127.0.0.1:5433 |

The sample database password in `.env.example` is for this local container only. Do not put a real provider key in git. `FOOTYSTATS_API_KEY` can stay empty.

## Commands

```bash
pnpm dev
pnpm build
pnpm lint
pnpm typecheck
pnpm test
pnpm db:up
pnpm db:down
pnpm db:migrate
pnpm db:generate
pnpm db:seed
pnpm data:ingest:footystats:demo
pnpm data:footystats:discover
pnpm data:footystats:plan
pnpm data:footystats:backfill -- --dry-run
pnpm data:coverage:report
pnpm ml:dataset:build -- --competition "Premier League" --season "2018/2019" --cutoff-hours 24
pnpm ml:dataset:build:historical -- --competition "Premier League" --country England
pnpm ml:models:train
pnpm ml:models:evaluate
pnpm ml:models:compare
pnpm ml:advanced:train
pnpm ml:advanced:evaluate
pnpm ml:advanced:compare
pnpm ml:advanced:features
pnpm data:footystats:discover:cups
pnpm data:footystats:plan:cups
pnpm data:footystats:import:cups
pnpm data:coverage:cups
pnpm ml:dataset:build:cross-competition
pnpm ml:models:train:context
pnpm ml:models:ablation
pnpm data:current:plan
pnpm data:current:sync --execute
pnpm ml:prospective:freeze
pnpm ml:prospective:predict
pnpm ml:prospective:predict --execute
pnpm ml:prospective:evaluate
pnpm ml:prospective:report
pnpm ml:prospective:refit
pnpm ml:prospective:refit --execute
pnpm daily:check
pnpm daily
```

Cup imports stay in dry-run until `--execute` is added. League-only features are unchanged. Cross-competition features are the separate `cross_competition_v1` set.

`pnpm dev` starts the API and the dashboard. Start Python separately:

```bash
cd services/ml
uv sync --python 3.12
uv run uvicorn football_analytics_ml.main:app --host 127.0.0.1 --port 8001
```

More commands, including CSV and StatsBomb imports and SQL inspection, are in [docs/development.md](docs/development.md).

## API

Read-only routes:

- `GET /api/health`
- `GET /api/competitions`
- `GET /api/competitions/:id/seasons`
- `GET /api/teams`
- `GET /api/teams/:id`
- `GET /api/matches`
- `GET /api/matches/:id`
- `GET /api/data-sources`
- `GET /api/ingestion-runs`
- `GET /api/statistics/overview`
- `GET /api/fixtures/upcoming`
- `GET /api/predictions`
- `GET /api/predictions/fixtures`
- `GET /api/predictions/summary`
- `GET /api/predictions/opportunities`
- `GET /api/predictions/:id`
- `GET /api/predictions/evaluation`
- `GET /api/models/prospective`

`GET /api/predictions/fixtures` pages through fixture groups. `page` defaults to 1 and `pageSize` is 10, 20, or 50. `total` counts groups of match, policy, and scheduled kickoff. Filters are `view` (`upcoming`, `results`, `all`), `competitionId`, `from`, `to`, `matchStatus`, `policy`, `model`, `modelVersion`, `role`, and `sort`. A date without a time uses Europe/Warsaw. A model filter selects fixtures and still returns the other stored versions. `GET /api/predictions/summary` repeats those filters without paging. Log loss and Brier score on that summary name the model version, the policy, and the evaluated fixture count.

Match listing accepts `page`, `pageSize` (max 100), `status`, `competitionId`, `seasonId`, `teamId`, `from`, `to`, and `search`. Imports are CLI-only.

## Ingestion

`pnpm data:ingest:footystats:demo` requests the documented Premier League 2018/2019 demonstration feed (`season_id=1625`, key `example`). Running it again does not duplicate matches, teams, or seasons.

## Historical training table

After that import, build the point-in-time dataset. The command only reads PostgreSQL. It does not call a provider and it does not need an API key.

```bash
pnpm ml:dataset:build -- \
  --competition "Premier League" \
  --season "2018/2019" \
  --cutoff-hours 24 \
  --output services/ml/data/processed
```

This writes `services/ml/data/processed/training_dataset.parquet`, `dataset_metadata.json`, and `data_quality_report.json`. Those generated files are gitignored. The default cutoff is 24 hours before kickoff. Feature rules, the Elo defaults, and the leakage limits are in [docs/feature-engineering.md](docs/feature-engineering.md) and [docs/historical-datasets.md](docs/historical-datasets.md).

One season is enough to check the pipeline. It is not enough evidence of model performance. Training is a separate command and is documented in [docs/model-training.md](docs/model-training.md).

Other commands:

- `pnpm data:ingest:footystats` for a keyed import. It exits if `FOOTYSTATS_API_KEY` is missing.
- `pnpm data:ingest:csv` for a local results file.
- `pnpm data:ingest:statsbomb:sample` for the structural fixture.
- `pnpm data:ingest:statsbomb -- --remote` for the StatsBomb open-data competitions file.

## Current limitations

- No accounts, payments, live betting, or bookmaker connections.
- Statistical models produce probabilities. They do not recommend bets, calculate expected value, or claim profit. Definitions are in [docs/model-evaluation.md](docs/model-evaluation.md). XGBoost and LightGBM probabilities follow the same rule and are documented in [docs/advanced-model-evaluation.md](docs/advanced-model-evaluation.md).
- FootyStats odds from this importer have no provider timestamp, so they are not usable as pre-match prices and are not model inputs.
- Cross-provider entity resolution is not implemented. The same club from two sources remains two teams until a later mapping step.
- StatsBomb events and lineups are not imported.
- Football-Data.co.uk is not downloaded automatically.
- The dashboard is an inspection tool, not a betting screen.
- The result-availability delay used by features and models is an assumption, not a recorded publication time.

## Prospective ledger

`pnpm data:players:plan` reads the player config and stored season manifests. It does not call FootyStats. The config lists five domestic leagues and eleven seasons, and `maxCompetitions` and `maxSeasons` keep an unfiltered plan to one league-season. `pnpm data:players:sync` is a dry run until `--execute` is passed and `config/player-ingestion.json` has `enabled` set to true. `pnpm daily` does not add player requests while `playerIngestion.enabled` is false. The storage and leakage rules are in [player data ingestion](docs/player-data-ingestion.md), [player data provenance](docs/player-data-provenance.md), and [player data coverage](docs/player-data-coverage.md).

`pnpm ml:prospective:evaluate` still defaults to `lead-24h`. Use `pnpm ml:prospective:evaluate -- --policy manual-daily-v1` for the manual ledger. `other_policy` in a `lead-24h` file is the count of rows from another policy, not a failed model.

`pnpm data:current:plan` only reads discovery manifests. `pnpm data:current:sync --execute` imports 2026/2027 competitions that the manifest marks available. `pnpm ml:prospective:predict` is a dry run of the `lead-24h` policy. `--execute` stores those probabilities with the real clock time.

`pnpm daily:check` previews the separate `manual-daily-v1` horizon (kickoff 6 to 48 hours away, five domestic leagues) without a provider call and without writing probabilities. The check report names the next fixtures, the UTC eligibility window, and a recommended time to run `pnpm daily` again. That recommendation is not a scheduler. `pnpm daily` synchronizes the current season, then stores that policy only when the sync succeeded and the fetch is fresh. It does not start cron or systemd. Shadow candidates `xgboost_c` `1.1.0` and `elo` `1.1.0` stay unused unless `--shadow` is passed or `shadow.enabled` is true. Promotion is a separate confirmed command. The difference between the two policies, the summary fields, and the recovery rules are in [docs/prospective-operations.md](docs/prospective-operations.md), [docs/prospective-monitoring.md](docs/prospective-monitoring.md), [docs/production-model-refit.md](docs/production-model-refit.md), and [docs/shadow-model-evaluation.md](docs/shadow-model-evaluation.md).

The `/predictions` dashboard is the place to page through that ledger, compare the stored model versions, and read a result only after a regulation score is attached. `pnpm ml:prospective:coverage` writes a database-only coverage report for a weekend. It does not call FootyStats.

The frozen XGBoost C and Elo versions and the monitoring reports are also described in [docs/prospective-predictions.md](docs/prospective-predictions.md), [docs/model-deployment.md](docs/model-deployment.md), and [docs/model-monitoring.md](docs/model-monitoring.md).

## Next phases

1. Collect prospective predictions before 2026/2027 kickoffs and score primary and shadow versions only on matching future fixtures. Do not treat 2024/2025 or 2025/2026 as an untouched holdout, and do not promote `1.1.0` from a handful of matches.
2. Decide whether a calibration layer is worth adding from the separated temperature experiment in `services/ml/artifacts/advanced-ml/reports/calibration.json`.
3. Keep ensembles out until the prospective ledger has a completed sample large enough for a paired comparison. Do not add betting recommendations.

Gradient-boosted training and the chronological comparison are documented in [docs/advanced-machine-learning.md](docs/advanced-machine-learning.md) and [docs/advanced-model-evaluation.md](docs/advanced-model-evaluation.md).
