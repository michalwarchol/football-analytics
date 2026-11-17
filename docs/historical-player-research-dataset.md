# Historical player research dataset

This dataset is an offline projection of the FootyStats `max_time` responses that are already stored under `services/ml/artifacts/player_data/experiments/`. It prepares player rows for later research. It does not train a model, call FootyStats, or write production player tables.

```text
pnpm data:players:research-dataset
```

The command has no `--execute` mode. A second run with the same sources leaves the files unchanged. `--replace` is required when the content checksum differs. `--include-partial` is the only way to publish a snapshot whose pager is incomplete, and that snapshot is labeled `DIAGNOSTIC_PARTIAL`.

The output lives under `services/ml/artifacts/player_data/research/`, which is ignored with the rest of `services/ml/artifacts/`. Rebuild it from the stored experiment files rather than committing the generated JSON.

## Layout

```text
research/
  manifest.json
  assessments/
    feature-readiness.json
    team-aggregation.json
    ingestion-cost.json
  premier-league/
    2022-2023/
      manifest.json
      current-observation.json
      snapshots/
      reports/
    2026-2027/
      manifest.json
      current-observation.json
      snapshots/
      reports/
```

One snapshot file contains one row per provider player at one requested cutoff. The root manifest records the dataset version `player-research-1`, the builder version, the generation time, the source checksums, and a content checksum. The generation time is not part of that content checksum.

## Clocks and provenance

`requestedCutoff` is the `max_time` instant that was requested. `maxTimeParameter` is that instant as a base-10 UNIX second. `fetchedAt` is when the stored response was downloaded. `firstObservedAt` is null because these experiment files do not carry the production observation clock. `publishedAt` is null because the provider body did not supply a publication time.

Every row from these files stays `RECONSTRUCTED_HISTORICAL_SNAPSHOT`. A passing checksum, a complete pager, or a cumulative total that moves in the expected direction does not promote the row to `CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION` or `VERIFIED_CONTEMPORANEOUS_OBSERVATION`. `trainingEligible` and `productionEligible` are false.

The Premier League 2026/2027 current observation collected on 2026-11-09 stays `CURRENT_OBSERVATION` in the production tables. The research manifest records that catalog entry and does not copy the player rows.

## Statistics and membership

Counts use the existing `normalizeLeaguePlayer` mapping. Zero stays zero. A missing or null provider value stays null. A raw `last_match_timestamp` of 0 becomes a null `lastMatchAt` and is counted separately as a raw zero, because the existing parser treats 0 as an absent timestamp rather than the Unix epoch.

Provider club id `-1` remains the documented "no loan" value and normalizes to null. Provider club id `0` is not defined as a club. In this research projection it is `UNRESOLVED_MEMBERSHIP`, while the raw id `0` is kept. The production normalizer is unchanged and still returns the string `"0"`. A later nonzero club id is `UNRESOLVED_CLUB_ID_LATER_OBSERVED`, not a verified transfer, and no transfer date is inferred. Two different nonzero club ids are a suspected club change, still without a date. `internalPlayerId` and `teamId` are null because the builder does not read production identity tables.

## Validation

The season report checks the cutoff, season id, player id, duplicate ids, negative values, timestamps, last-match order, cumulative decreases, missing statistics, club-id changes, pagination, source files, and checksums. Publication time, player-match participation, and dated membership stay `UNVERIFIED` because those sources are not in the experiment files. A valid checksum does not prove historical publication. Fixture kickoffs are not treated as player appearances.

An incomplete pager is not written as a complete population.

## What the assessments do not authorize

Feature readiness separates exploratory inspection, retrospective research that still needs publication and match evidence, verified historical pre-match use, and prospective use. None of the candidate fields is production-eligible.

The team aggregates (`team_player_goals_asof`, `team_player_assists_asof`, `team_player_minutes_asof`, `team_player_appearance_coverage`, `top_scorer_contribution`, `squad_minutes_concentration`, `squad_goal_concentration`) are described and not computed. They require a snapshot whose requested cutoff is strictly before the prediction cutoff and a verified dated membership. An observed club id is not that membership.

The ingestion comparison covers matchday, calendar, sparse, and hybrid acquisition for five leagues from 2016/2017 through 2025/2026. The request counts are products of labeled assumptions, including four pages per snapshot. They are not a budget. Player-match participation is not assumed to exist. A reconstructed snapshot is associated with a match only when its `requestedCutoff` is strictly before the prediction cutoff. `fetchedAt` is not a selection key, and the association is not production eligibility.

A later comparison uses the stored fixture dates instead of a flat 38-matchday grid. That command and its measured coverage are in [player acquisition strategy](player-acquisition-strategy.md). It does not replace this dataset.
