import { readFile } from "node:fs/promises";
import path from "node:path";
import { CUTOFF_A, CUTOFF_B, CURRENT_OBSERVATION_COLLECTION_DATE } from "../max-time-experiment/format.js";
import type { CurrentObservationCatalog } from "./schema.js";

export interface ResearchSource {
  competitionKey: "premier-league";
  competitionName: "Premier League";
  country: "England";
  seasonName: string;
  seasonSlug: string;
  providerSeasonId: string;
  directory: string;
  cutoffA: string;
  cutoffB: string;
  currentObservationReport: string | null;
  expectedCollectionDate: string | null;
}

export function defaultResearchSources(repoRoot: string): ResearchSource[] {
  return [
    {
      competitionKey: "premier-league",
      competitionName: "Premier League",
      country: "England",
      seasonName: "2022/2023",
      seasonSlug: "2022-2023",
      providerSeasonId: "7704",
      directory: path.join(repoRoot, "services/ml/artifacts/player_data/experiments/max-time-2022-2023"),
      cutoffA: "2022-10-01T00:00:00.000Z",
      cutoffB: "2023-03-01T00:00:00.000Z",
      currentObservationReport: null,
      expectedCollectionDate: null,
    },
    {
      competitionKey: "premier-league",
      competitionName: "Premier League",
      country: "England",
      seasonName: "2026/2027",
      seasonSlug: "2026-2027",
      providerSeasonId: "17146",
      directory: path.join(repoRoot, "services/ml/artifacts/player_data/experiments/max-time"),
      cutoffA: CUTOFF_A,
      cutoffB: CUTOFF_B,
      currentObservationReport: path.join(repoRoot, "services/ml/artifacts/player_data/reports/max-time-validation.json"),
      expectedCollectionDate: CURRENT_OBSERVATION_COLLECTION_DATE,
    },
  ];
}

export function toRepoRelative(repoRoot: string, filePath: string): string {
  const relative = path.relative(repoRoot, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return filePath;
  }
  return relative.split(path.sep).join("/");
}

/**
 * Reads the existing validation report's current-observation metadata.
 * Player rows are not copied. A missing report stays unverified rather than inventing the 533 count.
 */
export async function readCurrentObservationCatalog(input: {
  reportPath: string | null;
  repoRoot: string;
  expectedCollectionDate: string | null;
}): Promise<CurrentObservationCatalog> {
  if (!input.reportPath) {
    return absentCatalog("This season has no stored current-observation report.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(input.reportPath, "utf8")) as unknown;
  } catch {
    return absentCatalog("The current-observation report was not readable. The player count was not invented.");
  }
  const stored = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as { storedCurrentObservation?: unknown }).storedCurrentObservation
    : null;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return absentCatalog("The validation report has no stored current observation.");
  }
  const record = stored as Record<string, unknown>;
  if (record.provenance !== "CURRENT_OBSERVATION") {
    return absentCatalog("The stored observation is not labeled CURRENT_OBSERVATION. It was not relabeled.");
  }
  const collectionDate = typeof record.collectionDate === "string" ? record.collectionDate : null;
  if (input.expectedCollectionDate && collectionDate !== input.expectedCollectionDate) {
    return absentCatalog("The collection date does not match the retained current observation. It was not relabeled.");
  }
  return {
    includedInResearchRecords: false,
    relabeled: false,
    provenance: "CURRENT_OBSERVATION",
    status: "RETAINED_IN_PRODUCTION",
    collectionDate,
    reportedPlayerCount: typeof record.playersOnCollectionDate === "number" ? record.playersOnCollectionDate : null,
    fetchedAt: typeof record.fetchedAt === "string" ? record.fetchedAt : null,
    firstObservedAt: typeof record.firstObservedAt === "string" ? record.firstObservedAt : null,
    publishedAt: null,
    sourceReport: toRepoRelative(input.repoRoot, input.reportPath),
    trainingEligible: false,
    note: "These rows stay in the production tables with their existing provenance. This builder did not read or copy the player records and did not rewrite publishedAt.",
  };
}

function absentCatalog(note: string): CurrentObservationCatalog {
  return {
    includedInResearchRecords: false,
    relabeled: false,
    provenance: null,
    status: "UNVERIFIED",
    collectionDate: null,
    reportedPlayerCount: null,
    fetchedAt: null,
    firstObservedAt: null,
    publishedAt: null,
    sourceReport: null,
    trainingEligible: false,
    note,
  };
}
