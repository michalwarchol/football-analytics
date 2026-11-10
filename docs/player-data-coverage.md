# Player data coverage

`pnpm data:players:coverage` writes:

- `services/ml/artifacts/player_data/reports/player_coverage.json`
- `services/ml/artifacts/player_data/reports/player_coverage.md`
- `services/ml/artifacts/player_data/reports/player_quality.json`

The command reads the database and the stored league-list manifests. It does not call FootyStats. If no player rows exist, `imported` is false and the quality checks are `NOT_TESTED`.

`pnpm data:players:inspect` reads the same stored rows and prints field completeness, membership diagnostics, and the effective checkpoint. It does not call FootyStats and it does not update player rows, checkpoints, observations, or snapshots.

## What is documented

`/league-players` and `/player-stats` are documented. The season endpoint is paginated at 200 players and accepts `include=stats` and `max_time`. The field catalog in `apps/api/src/ingestion/players/fields.ts` lists the player-level counts that are mapped, including appearances, minutes, goals, assists, cards, clean sheets, conceded goals, starts, substitutions, key passes, tackles, blocks, clearances, saves, and total expected assists.

A stored provider season id is `AVAILABLE` even when no player import has been run. Those seasons stay `NOT_ATTEMPTED` and `NOT_CHECKED`. A league-season whose effective player checkpoint finished every reported page is `PAGINATION_COMPLETED`. That status is not field coverage. `statisticalFieldCoverage` is measured from `PlayerSeasonStatistics` and the stored raw payloads.

Base columns and `include=stats` columns are reported separately. A null stays null. A stored zero counts as present, with its own zero count, and is never treated as missing. A documented `include=stats` key that was requested and is absent from every stored payload is `UNAVAILABLE`. A column whose provider meaning was not confirmed stays `UNVERIFIED`, including when the candidate key is also absent. `CURRENT_OBSERVATION` snapshots stay out of the verified historical count.

## What is not verified

- Whether this subscription returns `detailed` statistics for seasons that have not been imported. A stored response that requested `include=stats` and contains no `detailed` object makes those mapped columns `UNAVAILABLE` for that import only.
- The total expected-goals field name. `detailed.xg_per_game_overall` is described as a team figure in the reviewed text, so it is not stored as player xG.
- Interceptions, save percentage, shot counts, and goals prevented. Those columns stay null.
- The match-details path and the lineup JSON shape. The parser accepts one object shape for saved payloads and records an issue for any other shape.
- Every `max_time` question in [player data provenance](player-data-provenance.md). Premier League 2026/2027 now has six stored pages and a post-execution state of zero missing pages. `pnpm data:players:max-time` reuses those pages and does not call the provider. The Premier League 2022/2023 dry run is separate and is not an authorization to fetch. A matching `max_time` body is still not a contemporaneous observation. See [historical player features](historical-player-features.md).

## What is unavailable

No FootyStats injury, suspension, doubtful, or expected-return endpoint was identified in the reviewed documentation. Injury coverage is `UNAVAILABLE` from this provider. That is a documentation result, not an empty live response.

Public alternatives, not connected and not purchased:

| Provider | What the public material describes | Point-in-time gap |
| --- | --- | --- |
| API-Football | Fixture lineups, injuries, and player statistics on paid plans. League coverage is broad. A free tier is heavily limited. | Injury rows often lack a reliable original publication time. Historical availability depends on the plan. |
| Sportmonks | Lineups, sidelined players, and suspensions in its football product. Pricing is plan-based and storage rights depend on the contract. | The same publication-time problem. Player ids would need a new mapping and must not be merged on name. |

Neither provider is called. `api-football` remains a seeded data-source identifier only.

## Quality checks

The checker reports `PASS`, `WARNING`, `FAIL`, or `NOT_TESTED` for duplicate ids, duplicate season observations, unmapped teams, ambiguous memberships, missing position, missing appearances, negative or non-numeric values, implausible minutes, timestamps, ordering, leakage (`last_match_timestamp` after `max_time`), missing season ids, incomplete pagination, duplicate raw observations, verified snapshots that disagree with their cutoff, post-cutoff transfer flags, inconsistent teams, and schema issues. Examples are external player ids and season ids. API keys are not included.

## Future features

Safe to store now, not safe to use in a historical model until provenance changes:

- Prior appearances, minutes, starts, goals, assists, and expected assists from a snapshot whose publication time is strictly before the cutoff.
- Rolling values built only from earlier `PlayerMatchStatistics` rows whose lineup or statistic publication time is before the cutoff.
- Goalkeeper minutes, conceded goals, clean sheets, and saves under the same rule.

Not safe yet:

- Any current season total used for an earlier match.
- A `max_time` reconstruction.
- A historical season import labeled `UNKNOWN_PROVENANCE`.
- Target-match lineups, goals, and cards.
- Inferred injuries or predicted lineups.

`clubsWithMappedMemberships` counts distinct mapped team ids. A player with a primary club and a loan has two membership rows, so membership records can exceed the player count. Earlier checkpoints stay stored when a later config fingerprint completes the same league-season. The effective status is the completed pagination. `recordsPersisted` on a checkpoint is the last attempt, not the stored player total.

Design leakage-safe features from columns whose stored completeness is known, and only from values whose publication time is strictly before the cutoff. Do not treat a completed page count, a `CURRENT_OBSERVATION` snapshot, or an unavailable `include=stats` column as that evidence.
