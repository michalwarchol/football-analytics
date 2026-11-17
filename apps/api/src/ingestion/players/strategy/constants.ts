/**
 * Acquisition assumptions for phase 5.3B.2B.
 * Page counts other than the listed Premier League responses are assumptions, not observed pager values.
 */

export const STRATEGY_PHASE = "5.3B.2B";

export const COMPETITIONS = [
  { key: "premier-league", name: "Premier League", country: "England" },
  { key: "la-liga", name: "La Liga", country: "Spain" },
  { key: "serie-a", name: "Serie A", country: "Italy" },
  { key: "bundesliga", name: "Bundesliga", country: "Germany" },
  { key: "ligue-1", name: "Ligue 1", country: "France" },
] as const;

export type CompetitionKey = (typeof COMPETITIONS)[number]["key"];

export const HISTORICAL_SEASONS = [
  "2016/2017",
  "2017/2018",
  "2018/2019",
  "2019/2020",
  "2020/2021",
  "2021/2022",
  "2022/2023",
  "2023/2024",
  "2024/2025",
  "2025/2026",
] as const;

export const CURRENT_SEASON = "2026/2027";

/** Seasons already scored in published evaluations. They are not an untouched holdout. */
export const EXPOSED_HOLDOUT_SEASONS = ["2024/2025", "2025/2026"] as const;

/**
 * Phase 4 used this season as development validation.
 * It may be a retrospective comparison season. It is not a new untouched test.
 */
export const EXPOSED_DEVELOPMENT_VALIDATION_SEASON = "2023/2024";

export const ORIGINAL_TRAIN_SEASONS = [
  "2016/2017",
  "2017/2018",
  "2018/2019",
  "2019/2020",
  "2020/2021",
  "2021/2022",
  "2022/2023",
] as const;

export const DEFAULT_CUTOFF_HOURS = 24;

/** Largest observed complete Premier League snapshot. Other leagues were not measured. */
export const ASSUMED_PAGES_PER_SNAPSHOT = 4;

/** Largest observed page was 445446 bytes. The estimate rounds that up. */
export const ASSUMED_BYTES_PER_PAGE = 450_000;

export const LARGEST_OBSERVED_PAGE_BYTES = 445_446;

/** One retry on a new page. This matches the historical experiment cap, not config maxRetries. */
export const RETRIES_PER_NEW_PAGE = 1;

export const CONFIGURED_MAX_RETRIES = 3;

export const PLANNING_AS_OF = "2026-11-17T00:00:00.000Z";

export const SAMPLE_SEED = 20260301;

export const EARLY_SEASON_DAYS = 14;

export const FRESHNESS_THRESHOLDS_DAYS = [7, 14, 30] as const;

export interface StoredSnapshot {
  competitionKey: CompetitionKey;
  seasonName: string;
  requestedCutoff: string;
  pages: number;
  complete: true;
  provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT";
}

/** Exact cached max_time responses. A different cutoff is not a cache hit. */
export const STORED_SNAPSHOTS: readonly StoredSnapshot[] = [
  {
    competitionKey: "premier-league",
    seasonName: "2022/2023",
    requestedCutoff: "2022-10-01T00:00:00.000Z",
    pages: 3,
    complete: true,
    provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
  },
  {
    competitionKey: "premier-league",
    seasonName: "2022/2023",
    requestedCutoff: "2023-03-01T00:00:00.000Z",
    pages: 4,
    complete: true,
    provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
  },
  {
    competitionKey: "premier-league",
    seasonName: "2026/2027",
    requestedCutoff: "2026-10-01T00:00:00.000Z",
    pages: 3,
    complete: true,
    provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
  },
  {
    competitionKey: "premier-league",
    seasonName: "2026/2027",
    requestedCutoff: "2026-11-01T00:00:00.000Z",
    pages: 3,
    complete: true,
    provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
  },
];

export const OBSERVED_PAGINATION_NOTE =
  "Premier League 2022/2023 returned max_page 3 on 2022-10-01 and max_page 4 on 2023-03-01. Premier League 2026/2027 returned max_page 3 at both stored cutoffs and for the completed current import. La Liga, Serie A, Bundesliga, and Ligue 1 page counts were not observed. Assumed pages are not those pager values.";

export function competitionKeyFor(name: string, country: string): CompetitionKey | null {
  const found = COMPETITIONS.find((competition) => competition.name === name && competition.country === country);
  return found?.key ?? null;
}
