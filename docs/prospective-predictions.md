# Prospective predictions

Phase 5 stores pre-match probabilities for fixtures that have not kicked off. A probability is not a guaranteed result, and this application does not place bets or recommend them.

The historical training path and the prospective path both call `build_feature_columns` and the dataset C context helpers in `football_analytics_ml.dataset`. Missing values stay null. They are not filled with zero. `feature_parity_version` in `config/prospective.json` is `1.0.0`, and `justified_feature_differences` is empty.

## Current-season ingestion

`config/current-season.json` names the 2026/2027 Premier League, La Liga, Serie A, Bundesliga, and Ligue 1 seasons, plus the European and domestic cups already selected for context. The plan reads discovery manifests. It does not call FootyStats and it does not invent a season id when the manifest has no row.

```bash
pnpm data:current:plan
pnpm data:current:sync -- --execute --discover
```

`--discover` is allowed only together with `--execute`, because league-list is a provider call. It writes `data/footystats/current-season-discovery.json` and `data/footystats/current-cup-discovery.json`. Those files are separate from the historical manifests. Sync then downloads only competitions whose 2026/2027 season is `AVAILABLE`. A completed checkpoint is refreshed, because kickoff, status, and scores change during the season. The client keeps the configured interval, timeout, and retry limit. A provider refusal is stored on the checkpoint and does not become a fixture.

Each persisted fixture state inserts a `MatchObservation` when the state fingerprint is new:

| Column | Meaning |
| --- | --- |
| `eventTime` | Kickoff on that observation |
| `publishedAt` | Provider publication time, or null when the payload did not include one |
| `fetchedAt` | Timestamp on the raw provider record |
| `firstObservedAt` | Clock time when this application inserted the row |

`publishedAt` is never copied from `fetchedAt`. Re-importing the same state does not move `firstObservedAt`.

## Prediction timing

The default policy is 24 hours before kickoff, with a 3-hour early window, so a row labeled `lead-24h` was created between 27 and 24 hours before the scheduled kickoff. Feature cutoff is `min(creation time, kickoff - lead hours)`. Creation time is the application clock. The command rejects a backdated timestamp.

| Situation | Stored policy | Timing |
| --- | --- | --- |
| Inside the lead window | `lead-24h`, `lead-6h`, or `lead-1h` | `ON_TIME` |
| Earlier than the window, `--allow-early` | `lead-24h-early` | `ON_TIME`, warning that it is not the lead-time forecast |
| After the cutoff and before kickoff, `--allow-late` | `lead-24h-late` | `LATE` |
| At or after kickoff | not stored | — |

`LATE` and `early` rows are excluded from the default `lead-24h` evaluation. A postponed kickoff keeps the original probability row and marks it `SUPERSEDED` when a new row is stored for the new kickoff.

## What a prospective row contains

`ProspectivePrediction.origin` is constrained to `PROSPECTIVE`. Retrospective ledgers stay in the Phase 3 and Phase 4 artifact files. The database trigger rejects updates to probabilities, cutoff, kickoff, creation time, feature snapshot, and freshness. `recordStatus` and `supersededById` may change. The unique key is match, model version, policy name, and scheduled kickoff.

`ProspectiveOutcome` stores the later result and whether it is eligible. A `0-0` score on a match that is not `FINISHED` is not a draw. `CANCELLED`, `ABANDONED`, and `POSTPONED` matches are excluded. Non-regulation score semantics are excluded.

## Commands

```bash
pnpm ml:prospective:freeze
pnpm ml:prospective:predict
pnpm ml:prospective:predict -- --execute
pnpm ml:prospective:predict -- --execute --lead-hours 24,6,1
pnpm ml:prospective:evaluate
pnpm ml:prospective:report
pnpm ml:prospective:schedule
```

`predict` is a dry run until `--execute`. Freeze copies the existing XGBoost C and Elo artifacts. It does not refit them. See `docs/model-deployment.md` and `docs/model-monitoring.md`.

## API and dashboard

Read-only routes:

- `GET /api/fixtures/upcoming`
- `GET /api/predictions`
- `GET /api/predictions/:id`
- `GET /api/predictions/evaluation`
- `GET /api/models/prospective`

The dashboard page is `/predictions`. Filters are league, date, model, and prediction status.

## Known limitations

- 2026/2027 fixtures are not assumed to be in the provider subscription. A missing manifest row stays unavailable.
- Historical results imported before `MatchObservation` existed still use the kickoff-plus-delay assumption. Predictions that depend on them are `UNVERIFIED` unless `block_on_unverified_history` is turned on.
- Elo is keyed by the competition ids in the saved artifact. A rebuilt database with new ids cannot use that Elo file.
- No prospective log loss is evidence until rows have been stored before real kickoffs and scored after those matches finish.
- The scheduler in `config/prospective.json` is off. `pnpm ml:prospective:schedule` does not call FootyStats and does not stay running.
