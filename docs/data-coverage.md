# Data coverage

`pnpm data:coverage:report` reads PostgreSQL and, when `data/footystats/season-discovery.json` exists, adds discovered seasons that have no rows yet. It writes `data/footystats/coverage-report.json` and prints a text summary. It does not call FootyStats.

The report is not a checkpoint. A checkpoint becomes `COMPLETED` when every page was fetched and the normalized matches were persisted. Coverage can still be `PARTIAL` or `COMPLETE_WITH_LIMITATIONS` after that, because a stored match can lack xG, shots, or a known odds timestamp.

## Measures

For each competition and season the report counts:

| Measure | Rule |
| --- | --- |
| Expected matches | `providerTotalResults` from the latest checkpoint, or unknown |
| Imported matches | rows in `Match` |
| Finished matches | `status = FINISHED` |
| Reliable kickoffs | `kickoffPrecision = INSTANT` |
| Complete results | finished, with both goal counts present |
| xG, xGA, shots, shots on target, corners | both teams have a non-null FootyStats value |
| Explicit zero xG | at least one team has xG stored as 0 |
| Player statistics | at least one `PlayerMatchStatistics` row |
| Odds | FootyStats `OddsSnapshot` rows, and how many have `timingKnown = true` |

A null statistic is missing. A stored zero is present. When every finished match lacks a statistic, the support flag is `UNSUPPORTED_OR_ABSENT` rather than a claim that the value was zero.

Percentages use the imported-match count for results, kickoffs, player statistics, and odds coverage. xG and the other match statistics use the finished-match count. Verified odds timestamps use the odds-row count. A percentage is `n/a` when the denominator is zero.

Only seasons mapped to the `footystats` data source are read from the database. Another provider's season is not judged as missing FootyStats xG.

## Statuses

`COMPLETE` means all of the following:

- the provider total is known and equals the imported count
- every match is finished, has both scores, and has an `INSTANT` kickoff
- every finished match has xG, xGA, shots, shots on target, and corners for both teams
- every odds row has `timingKnown = true`
- the checkpoint is not `FAILED`, `PARTIAL`, or `RUNNING`

Matching an expected match count is not enough. The statistic checks still have to pass.

`COMPLETE_WITH_LIMITATIONS` means those core results and match statistics are present, but at least one limitation remains. The usual ones are an unknown provider total, no odds rows, or odds whose capture time was not supplied by the provider. The current demonstration season is in this status: the scores and match statistics are present, and the stored prices have `timingKnown = false`.

`PARTIAL` means a match, a score, a kickoff, or a core statistic is missing, the imported count differs from a known provider total, or the latest checkpoint is `PARTIAL`, `RUNNING`, or `FAILED` while rows exist.

`FAILED` means the latest checkpoint is `FAILED` and no matches are stored.

`NOT_IMPORTED` means no matches are stored and there is no failed checkpoint. Discovered seasons that were never downloaded are reported here.

Player statistics are counted and explained. Their absence does not by itself change the status, because the default import does not request them.

An explicit xG of zero is mentioned in the reasons and does not by itself change the status. It is not a missing value.
