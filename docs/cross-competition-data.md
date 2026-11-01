# Cross-competition data

Domestic league matches remain the prediction targets. Cup matches are historical context. Those roles are independent and live in `config/competition-catalog.json` and `config/cup-import.json`, not in scattered conditionals.

## Competitions

Selected for cup import when discovery finds exactly one provider row:

- UEFA Champions League
- UEFA Europa League
- UEFA Conference League, from 2021/2022. Earlier seasons are not invented.
- FA Cup
- EFL Cup. The provider name may be League Cup.
- Copa del Rey
- DFB-Pokal
- Coppa Italia
- Coupe de France

The catalog also lists European qualification and domestic super cups. Discovery can report them. They are not imported unless `selectedCompetitions` names them.

The configured range is 2016/2017 through 2026/2027. A season is imported only when `/league-list` returns `season.id`. The application does not calculate that id.

## Classification

`Competition.category` is one of `DOMESTIC_LEAGUE`, `DOMESTIC_CUP`, `DOMESTIC_LEAGUE_CUP`, `EUROPEAN_CUP`, `EUROPEAN_QUALIFICATION`, `DOMESTIC_SUPER_CUP`, or `OTHER`.

`Competition.type` stays the coarser provider type. Existing league rows are backfilled to `DOMESTIC_LEAGUE`. A cup is not inferred from its name during that backfill.

## Import

Cup import uses the same FootyStats client, pagination, retries, rate limit, checkpoints, raw payloads, and normalizer as the league backfill.

```bash
pnpm data:footystats:discover:cups
pnpm data:footystats:plan:cups
pnpm data:footystats:plan:cups -- --competition "UEFA Champions League" --season "2023/2024"
pnpm data:footystats:import:cups
pnpm data:footystats:import:cups -- --competition "FA Cup" --season "2023/2024" --execute
pnpm data:coverage:cups
```

Every import command is a dry run until `--execute` is present. `--execute` is the only switch that calls `/league-matches`. Discovery calls `/league-list` and does not download matches.

`config/cup-import.json` keeps `"dryRun": true`. The plan prints the estimated request count. One request is estimated per remaining season because `max_per_page` is 1000. If the provider returns more pages, the importer fetches them and the estimate was low.

If the provider returns 401, 402, or 403, the checkpoint records `SUBSCRIPTION_OR_ACCESS`. That is an access limitation, not a failed score normalization.

League-list does not document an entitlement field. The manifest stores `UNKNOWN` unless the payload contains `selected`, `subscribed`, `subscription`, `entitled`, or `access`.

An ambiguous alias, such as two Champions League rows in different provider countries, is not imported.

## Team identity

Provider team ids stay in `ProviderEntityMapping`. The same FootyStats team id in two competitions resolves to the same canonical team because the mapping key is the provider id, not the competition.

A new provider id is never linked because its name matches an existing club. The import creates a separate team and a `PENDING` row in `TeamMappingReview`. A repeated provider id whose name no longer matches the stored club keeps the original team and writes a `CONFLICT` review. Youth, reserve, and women's sides are not merged into a senior club by name similarity.

Manual linking remains `pnpm data:resolve:team`.

## Score semantics

`homeGoals` and `awayGoals` are regulation-time goals only when `scoreSemantics` is `REGULATION`, `AFTER_EXTRA_TIME`, or `SHOOTOUT`.

- League imports treat the provider total as the regulation score.
- A cup total is copied into `homeGoals` only when goal minutes, an explicit full-time field, or `extraTimeMinutes: 0` distinguishes 90 minutes from extra time and penalties.
- Otherwise `scoreSemantics` is `UNKNOWN`, `homeGoals` stays null, and the provider total is kept in `reportedHomeGoals` and `reportedAwayGoals`.
- `90+2` is regulation stoppage. A minute from 91 through 120 is extra time. Penalty tokens are not goals.
- `extraTimeMinutes` is stored only when the provider sends it. Cup matches are not assumed to last 120 minutes.
- `no_home_away: true` sets `noHomeAway` and `neutralVenue`. A listed home team is not given home advantage for that match. A missing flag stays null.

The raw payload remains in `RawProviderRecord`.

## Coverage

`pnpm data:coverage:cups` reports, per cup season, imported matches, finished matches, matches that include a club from the five leagues, instant kickoffs, regulation scores, xG, xGA, shots, extra-time information, and neutral-venue flags.

It also counts cup matches per target-league club and season. A non-zero count means those rows were stored. It does not mean the competition or the club's calendar is complete.

## Preservation

The migration adds columns and widens the match unique key. It does not delete league matches, statistics, odds, raw payloads, mappings, or checkpoints. Do not run `prisma migrate reset` against the development database.
