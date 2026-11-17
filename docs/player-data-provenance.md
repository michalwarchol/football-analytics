# Player data provenance

`fetchedAt`, `firstObservedAt`, and `publishedAt` are different clocks.

| Clock | Meaning |
| --- | --- |
| `fetchedAt` | Provider response time for the page that contained the record |
| `firstObservedAt` | Clock time when this application inserted the observation. It is not updated when the same checksum is seen again |
| `publishedAt` | A publication time supplied by the provider. The reviewed player schema did not include one, so imports store null |
| `asOf` / `requestedCutoff` | The `max_time` instant when a historical request asked for it. It is not a publication time |

Raw payloads are stored in `RawProviderRecord` with category `PLAYER`. A changed checksum inserts a new raw row. The request parameters stored on `PlayerDataObservation` are `season_id`, `page`, `include`, and `max_time`. The API key is not stored.

## Provenance labels

| Label | When it is used | Safe before a cutoff |
| --- | --- | --- |
| `VERIFIED_HISTORICAL_SNAPSHOT` | A provider publication time is present | Only when `publishedAt` and `asOf` are both strictly before the cutoff |
| `RECONSTRUCTED_HISTORICAL_SNAPSHOT` | `max_time` was requested and no publication time was supplied | No |
| `CURRENT_OBSERVATION` | Current-season response, or a response that carries a publication time and no `max_time` | Only when `firstObservedAt` and `publishedAt` are strictly before the cutoff |
| `UNKNOWN_PROVENANCE` | A historical season response without `max_time` and without a publication time | No |

The importer does not assign `VERIFIED_HISTORICAL_SNAPSHOT` to an ordinary league-players response. A current-season row is still not a pre-match feature when `publishedAt` is null. That matches the existing rule for team snapshots: an unknown publication time is not usable.

End-of-season totals, appearances in the match being predicted, later transfers, and lineup rows first observed after the cutoff are not pre-match features. A target-match lineup is stored on `PlayerMatchStatistics` and is not copied into an earlier snapshot.

## max_time

The league-players documentation says `max_time` is a UNIX timestamp and that the response contains statistics as of that time. Premier League 2026/2027 has been compared at two cutoffs with every page the pager reported. No provider publication time was returned, so production behavior stays `UNVERIFIED`. The offline questions are in `MAX_TIME_VALIDATION_CASES`:

1. Does it change every statistic?
2. Does it change which players are returned?
3. Are later arrivals excluded?
4. Are later matches excluded, including the effect on `last_match_timestamp`?
5. How are postponed fixtures treated?
6. How are in-season loans and transfers split?
7. Are the totals reconstructed, or copied from the latest season record?
8. Do age, rank, and `detailed` rates follow the same cutoff?
9. Does a later identical `max_time` request change the checksum?

Until those checks have been run with an authorized key, a `max_time` row stays `RECONSTRUCTED_HISTORICAL_SNAPSHOT`. `historicalSnapshots` cannot be enabled in the config. The Premier League 2026/2027 comparison has now stored every page the pager reported. That result is chronologically plausible and still not a contemporaneous observation, because the provider did not return a publication time.

## max_time experiment

`pnpm data:players:max-time` plans the Premier League 2026/2027 comparison and does not call FootyStats. It reuses every valid response already stored under `services/ml/artifacts/player_data/experiments/max-time/`. A stored page is identified by its checksum. A checksum mismatch is reported and the file is not replaced.

The report keeps three separate views. `preExecutionPlan` is the missing-page list before any request in that process. `executionSummary` is what that process sent, including pages it skipped because they were already stored. `postExecutionState` is calculated again after the inventory is reloaded. A completed run reports zero missing pages in the post-execution state. A later run does not request those pages. The six stored responses are season `17146`. They are not reused for another season.

The documented parameter is a base-10 UNIX timestamp in seconds. The client sends `max_time` that way. October 1, 2026 00:00 UTC is `1790812800`. November 1, 2026 00:00 UTC is `1793491200`. Milliseconds and ISO-8601 strings are rejected before a request. A response that uses this parameter stays `RECONSTRUCTED_HISTORICAL_SNAPSHOT` with semantics `UNVERIFIED` until a provider publication time exists. `max_time` by itself is not that publication time, and this experiment does not invent one.

| Snapshot | Source | Requests |
| --- | --- | --- |
| A | `GET /league-players`, `include=stats`, `max_time=1790812800`, pages 1–3 | Stored. A later dry run requests 0 pages |
| B | `GET /league-players`, `include=stats`, `max_time=1793491200`, pages 1–3 | Stored. A later dry run requests 0 pages |
| C | Stored `CURRENT_OBSERVATION` rows collected on 2026-11-09, when that clock is present | 0 |

```text
pnpm data:players:max-time
```

`--execute` alone does not refresh a stored page and does not fetch a later page. `--budget` is the successful-request cap, not a page count that can grow. A plan larger than the cap is rejected before the first request. The allow-list is only the missing Premier League 2026/2027 pages. Another competition, season, or page is not added from the pager of a different response. The next historical plan is Premier League 2022/2023 and is described in [historical player features](historical-player-features.md). Its command writes a separate plan and does not replace these six files.

Premier League 2022/2023 is stored separately under `services/ml/artifacts/player_data/experiments/max-time-2022-2023/`. That inventory expects 1 October 2022 (`1664582400`) and 1 March 2023 (`1677628800`). Applying the 2026/2027 cutoffs to those files is a validation failure, not a filename mismatch. The six 2026/2027 responses stay in their own directory and are not reused. All seven 2022/2023 files remain `RECONSTRUCTED_HISTORICAL_SNAPSHOT` with semantics `UNVERIFIED`. Snapshot A is pages 1–3 and snapshot B is pages 1–4. A rejected file is not counted as a completed cached page, and a valid file is not requested again.

`--complete-pages` reads the cached responses after checksum, season, cutoff, `max_time`, page number, and pager checks. Before any request, `--budget` must equal the number of pages still missing. The budget does not count a valid cached response. One retry per new page is included in the HTTP cap. After the requests, the original budget stays the authorization record and the reloaded inventory supplies the remaining pages. A completed run with an authorized budget of 5 and a remaining requirement of 0 is not a budget failure. A later command whose budget does not equal the pages missing at its start is still refused before a request. A completed page is not requested again.

The stock `FootyStatsClient` still has no shared HTTP cap, so the experiment will not use it alone. Raw files stay out of `PlayerSeasonStatistics`. `firstObservedAt`, `publishedAt`, and the current provenance are not rewritten.

The comparison matches provider player ids, including when the page order changes. It reports players compared, players whose statistics changed, players whose statistics did not change, players excluded because a value is missing, the number of individual field changes, the changes by field, and whether the example list was truncated. A field-change count is not a player count. Zero appearances stay zero. Null stays null. A decrease is recorded and is not relabeled as a correction without match-level evidence.

Stored fixtures can show that a `last_match_timestamp` is after the cutoff, and they can show that an appearance count is above the club's dated fixture count. They do not, by themselves, verify a season total. If `PlayerMatchStatistics` does not identify the player, the match-history checks stay `UNVERIFIED`.

## Research trust levels

These four labels are how the experiment report describes trust. Only the first two exist in production provenance. The report does not write the other two, and it does not train on them.

| Label | Meaning | Stored by this experiment |
| --- | --- | --- |
| `CURRENT_OBSERVATION` | The current-season rows already in the database | No. They are read and left unchanged |
| `RECONSTRUCTED_HISTORICAL_SNAPSHOT` | `max_time` was requested and no publication time was supplied | Yes, as an unverified experiment file only |
| `CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION` | Proposed when complete pages pass the chronological checks. It is not a publication time | No |
| `VERIFIED_CONTEMPORANEOUS_OBSERVATION` | A provider publication time is strictly before the cutoff | No. `max_time` does not grant it |

A last-match time at or before the cutoff shows that the returned totals exclude later matches. It does not show that the provider published those totals before the cutoff. `published_before_cutoff` stays `UNVERIFIED` without a provider publication time. Players absent from a loaded page are not treated as missing from the season. The report is `services/ml/artifacts/player_data/reports/max-time-validation.json` and the matching Markdown file. These files are not training data, and this command does not change the XGBoost or Elo models.

## Research dataset

`pnpm data:players:research-dataset` writes an isolated dataset under `services/ml/artifacts/player_data/research/`. A reconstructed file stays `RECONSTRUCTED_HISTORICAL_SNAPSHOT`. A chronological check does not promote it to `CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION` or `VERIFIED_CONTEMPORANEOUS_OBSERVATION`. The stored current observation from 2026-11-09 stays `CURRENT_OBSERVATION` in the production tables and is not copied. The builder does not set `publishedAt` and does not call FootyStats. Details are in [historical player research dataset](historical-player-research-dataset.md).

## Prospective research label

`playerSnapshotUsableBeforeCutoff` still rejects a current observation when `publishedAt` is null. That production rule is unchanged. A separate research check may accept a prospective observation when every required page was checksummed and received strictly before the prediction cutoff, `lastMatchAt` is present and not after the cutoff, and the snapshot is inside the freshness threshold. The observation time is the latest page clock. An earlier page does not cover a page that arrived later. `requestedCutoff` is not that clock, and `publishedAt` is not invented. A reconstructed historical file is not relabeled. The check lives in `apps/api/src/ingestion/players/strategy/provenance-policy.ts` and does not write player rows. See [player acquisition strategy](player-acquisition-strategy.md).

## Availability

`PlayerAvailability` can store a provider status, a normalized status, `observedAt`, and a separate `publishedAt`. The mapper accepts strings such as `injured`, `out injured`, `suspended`, and `doubtful`. An unknown string stays `UNKNOWN` with the provider text preserved. No row is created because a player is missing from a feed or because the player did not start the previous match. This phase does not insert injury rows.
