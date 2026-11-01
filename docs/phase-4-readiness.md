# Phase 4 readiness

Phase 3.3 does not train a gradient-boosted model. It records which warnings are data limits and which stored values were placeholders.

## Unplayed scores

FootyStats sends `homeGoalCount` 0, empty goal-minute arrays, and shot counts of `-1` for matches whose status is `canceled`, `incomplete`, or `suspended`. Those rows were stored as regulation 0-0. The status was already enough to keep them out of Elo, form, goals, xG, rest, and congestion. New imports now store null goals and `UNKNOWN` score semantics, and they do not write the placeholder expected-goals zeros. A reviewed repair applies the same rule only where the latest raw payload matches that signature. A finished 0-0 is left unchanged.

The Ligue 1 match Nantes vs Toulouse on 2026-05-17 remains `SCHEDULED`. The provider status is `incomplete`. The repair removes the placeholder score and does not mark the match finished.

## Cup scores

Cup rows fall into four uses:

- Unplayed fixtures (`SCHEDULED`, `CANCELLED`, `UNKNOWN`, and the other non-finished statuses) affect neither schedule nor goals.
- Finished matches with `UNKNOWN` semantics and null goals count as matches that took place. They do not contribute goals, xG, or form. Null is not replaced with 0-0.
- `AFTER_EXTRA_TIME` and `SHOOTOUT` rows contribute the stored regulation-time goals when those columns are present.
- A season with no imported rows is missing history. It is not zero cup matches.

## Team identity

Twelve `TeamMappingReview` rows are still `PENDING`. Twelve normalized names each belong to two team rows. None of those rows appear in a domestic-league match for the five target leagues. The two `Aris` rows and the two `Rudar` rows have different FootyStats ids and different opponents, so they were not merged. Cup history for those non-target clubs can be split across ids. That split does not change a target club's own match list.

## League coverage that was not rewritten

- Serie A 2022/2023 has 380 stored finished matches. The match checkpoint says the provider total is 381 and the import is `PARTIAL`. The missing fixture was not invented.
- Ligue 1 2019/2020 has 101 cancelled fixtures from the curtailed season. They are not results.
- Ligue 1 2025/2026 has one remaining `SCHEDULED` fixture, described above.
- La Liga 2023/2024, La Liga 2024/2025, Ligue 1 2016/2017, and Serie A 2019/2020 each have one finished match whose provider shot count is `-1`. Stored shots stay null. The stored expected goals on those finished rows were not rewritten, because changing them would move the existing dataset, and a completed match with `xG` 0 is not by itself proof that the value is a placeholder.

## Availability

Datasets for delays of 3, 12, and 24 hours are written under `services/ml/data/processed/availability-sensitivity/` when `pnpm ml:dataset:availability-sensitivity` is run. The Phase 3 Parquet files and model artifacts are not replaced. The Elo validation comparison uses the historical training seasons and the 2023/2024 validation fixtures. It does not select a delay.

## Evaluation

See `docs/model-evaluation.md` for the training, development, exposed, and prospective periods. `services/ml/artifacts/cross-competition/readiness.json` is current only when its status is not `cup_history_not_imported` while the dataset metadata reports cup matches. Audit reports include a generation timestamp, feature schema version, dataset fingerprint, database fingerprint, and model artifact versions.

Phase 4 gradient-boosted models are written under `services/ml/artifacts/advanced-ml/` and do not replace the Phase 3 model files. The procedure is in `docs/advanced-machine-learning.md`.
