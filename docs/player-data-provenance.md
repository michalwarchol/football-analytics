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

The league-players documentation says `max_time` is a UNIX timestamp and that the response contains statistics as of that time. This repository has not compared two authorized responses, so the behavior is `UNVERIFIED`. The offline questions are in `MAX_TIME_VALIDATION_CASES`:

1. Does it change every statistic?
2. Does it change which players are returned?
3. Are later arrivals excluded?
4. Are later matches excluded, including the effect on `last_match_timestamp`?
5. How are postponed fixtures treated?
6. How are in-season loans and transfers split?
7. Are the totals reconstructed, or copied from the latest season record?
8. Do age, rank, and `detailed` rates follow the same cutoff?
9. Does a later identical `max_time` request change the checksum?

Until those checks have been run with an authorized key, a `max_time` row stays `RECONSTRUCTED_HISTORICAL_SNAPSHOT`. `historicalSnapshots` cannot be enabled in the config.

## Availability

`PlayerAvailability` can store a provider status, a normalized status, `observedAt`, and a separate `publishedAt`. The mapper accepts strings such as `injured`, `out injured`, `suspended`, and `doubtful`. An unknown string stays `UNKNOWN` with the provider text preserved. No row is created because a player is missing from a feed or because the player did not start the previous match. This phase does not insert injury rows.
