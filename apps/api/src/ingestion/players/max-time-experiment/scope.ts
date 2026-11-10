import { CURRENT_OBSERVATION_COLLECTION_DATE, CUTOFF_A, CUTOFF_B } from "./format.js";

/** One league-season comparison. The default scope is the stored Premier League 2026/2027 experiment. */
export interface ExperimentScope {
  competitionName: "Premier League";
  country: "England";
  seasonName: string;
  cutoffA: string;
  cutoffB: string;
  currentObservationCollectionDate: string | null;
}

export const CURRENT_SEASON_SCOPE: ExperimentScope = {
  competitionName: "Premier League",
  country: "England",
  seasonName: "2026/2027",
  cutoffA: CUTOFF_A,
  cutoffB: CUTOFF_B,
  currentObservationCollectionDate: CURRENT_OBSERVATION_COLLECTION_DATE,
};

export const PREMIER_LEAGUE_2022_SCOPE: ExperimentScope = {
  competitionName: "Premier League",
  country: "England",
  seasonName: "2022/2023",
  cutoffA: "2022-10-01T00:00:00.000Z",
  cutoffB: "2023-03-01T00:00:00.000Z",
  currentObservationCollectionDate: null,
};

/** The prepared historical command may fetch page 1 at each cutoff and nothing else. */
export const HISTORICAL_PAGE_ONE_CEILING = {
  successfulRequests: 2,
  maxAttemptsPerRequest: 2 as const,
  httpAttemptsIncludingRetries: 4,
};

/**
 * Later pages stay under this ceiling after a cached page 1 has revealed max_page.
 * The ceiling is not a standing authorization. A run fetches those pages only with
 * --complete-pages, --execute, --authorize-historical, and a budget equal to the
 * missing pages. Cached pages are not requested again.
 */
export const HISTORICAL_COMPLETION_CEILING = {
  maxPagesPerCutoff: 4,
  successfulRequests: 8,
  maxAttemptsPerRequest: 2 as const,
  httpAttemptsIncludingRetries: 16,
  authorized: false as const,
};

export const PROTECTED_EXPERIMENT_KEY = "max-time";
export const HISTORICAL_EXPERIMENT_KEY = "max-time-2022-2023";
export const HISTORICAL_REPORT_STEM = "max-time-2022-2023-plan";
