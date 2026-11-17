import { readFile } from "node:fs/promises";
import path from "node:path";
import { maxTimeQueryValue } from "../max-time-experiment/format.js";
import type { ExperimentInventory, StoredExperimentPage } from "../max-time-experiment/inventory.js";
import { coverageForPages, playerFromProviderRecord, snapshotFromLeaguePlayersPages, type ProviderPlayerPage } from "../max-time-experiment/parse.js";
import type { ExperimentSnapshot, SnapshotCoverage } from "../max-time-experiment/types.js";
import { normalizeLeaguePlayer } from "../normalize.js";
import { projectMembership, providerTeamId, rawIdentifier } from "./membership.js";
import { RESEARCH_DATASET_VERSION, type PopulationClaim, type ResearchPlayerRecord, type SourcePageRef } from "./schema.js";
import { toRepoRelative, type ResearchSource } from "./sources.js";

export interface AssembledSnapshot {
  label: "A" | "B";
  requestedCutoff: string;
  maxTimeParameter: string;
  fetchedAt: string | null;
  coverage: SnapshotCoverage;
  populationClaim: PopulationClaim;
  includedInResearchDataset: boolean;
  sourcePages: SourcePageRef[];
  missingPages: number[];
  duplicatePlayerIds: string[];
  missingPlayerIds: number;
  /** Unique parsed players, including rows withheld from the published dataset. */
  parsedRecords: ResearchPlayerRecord[];
  /** Rows written into the research dataset. Empty when an incomplete population is withheld. */
  records: ResearchPlayerRecord[];
  experimentSnapshot: ExperimentSnapshot | null;
  problems: string[];
}

export async function assembleSeasonSnapshots(input: {
  source: ResearchSource;
  repoRoot: string;
  inventory: ExperimentInventory;
  includePartial: boolean;
}): Promise<AssembledSnapshot[]> {
  const labels = ["A", "B"] as const;
  const snapshots: AssembledSnapshot[] = [];
  for (const label of labels) {
    const cutoff = label === "A" ? input.source.cutoffA : input.source.cutoffB;
    const pages = input.inventory.pages
      .filter((page) => page.label === label && page.seasonId === input.source.providerSeasonId)
      .sort((left, right) => left.page - right.page);
    snapshots.push(await assembleSnapshot({ ...input, label, cutoff, pages }));
  }
  return snapshots;
}

async function assembleSnapshot(input: {
  source: ResearchSource;
  repoRoot: string;
  includePartial: boolean;
  label: "A" | "B";
  cutoff: string;
  pages: StoredExperimentPage[];
}): Promise<AssembledSnapshot> {
  const problems: string[] = [];
  const loaded: Array<{ requestedPage: number; page: ProviderPlayerPage; stored: StoredExperimentPage; provider: string }> = [];
  for (const stored of input.pages) {
    const envelope = await readEnvelope(stored.path);
    if (envelope.provider !== "footystats") {
      problems.push(`${stored.fileName}: provider is not footystats.`);
      continue;
    }
    if (envelope.productionTablesWritten !== false) {
      problems.push(`${stored.fileName}: productionTablesWritten is not false.`);
      continue;
    }
    const payload = stored.payload as ProviderPlayerPage;
    loaded.push({ requestedPage: stored.page, page: payload, stored, provider: envelope.provider });
  }
  const audits = loaded.map((entry) => ({
    currentPage: entry.stored.pagination?.currentPage ?? null,
    maxPage: entry.stored.pagination?.maxPage ?? null,
    resultsPerPage: entry.stored.pagination?.resultsPerPage ?? null,
    totalResults: entry.stored.pagination?.totalResults ?? null,
    returnedCount: entry.stored.pagination?.returnedCount ?? 0,
    requestedPage: entry.requestedPage,
  }));
  const experimentSnapshot = loaded.length
    ? snapshotFromLeaguePlayersPages({
        label: input.label,
        requestedCutoff: input.cutoff,
        maxTimeParameter: maxTimeQueryValue(input.cutoff),
        fetchedAt: latestFetchedAt(loaded.map((entry) => entry.stored.fetchedAt)),
        firstObservedAt: latestFetchedAt(loaded.map((entry) => entry.stored.fetchedAt)),
        pages: loaded.map((entry) => ({ requestedPage: entry.requestedPage, page: entry.page })),
      })
    : null;
  const records = projectRecords(input, loaded);
  if (experimentSnapshot) {
    const projected = records.map((record) => record.providerPlayerId).join(",");
    const existing = experimentSnapshot.players.map((player) => player.externalPlayerId).join(",");
    if (projected !== existing) {
      problems.push("The research projection diverged from the existing player parser.");
    }
  }
  const maxPage = audits[0]?.maxPage ?? null;
  const missingPages = missingPageNumbers(maxPage, loaded.map((entry) => entry.requestedPage));
  const coverage = experimentSnapshot?.coverage ?? coverageForPages(audits);
  const claim = problems.length > 0 ? "WITHHELD_INCOMPLETE" : populationClaim(coverage, input.includePartial);
  const published = claim !== "WITHHELD_INCOMPLETE";
  return {
    label: input.label,
    requestedCutoff: input.cutoff,
    maxTimeParameter: maxTimeQueryValue(input.cutoff),
    fetchedAt: loaded.length ? latestFetchedAt(loaded.map((entry) => entry.stored.fetchedAt)) : null,
    coverage,
    populationClaim: claim,
    includedInResearchDataset: published,
    sourcePages: loaded.map((entry) => ({
      sourceFile: toRepoRelative(input.repoRoot, entry.stored.path),
      page: entry.requestedPage,
      checksum: entry.stored.checksum,
      fetchedAt: entry.stored.fetchedAt,
      playerCount: Array.isArray(entry.page.data) ? entry.page.data.length : 0,
      provider: entry.provider,
    })),
    missingPages,
    duplicatePlayerIds: experimentSnapshot?.duplicatePlayerIds ?? [],
    missingPlayerIds: experimentSnapshot?.missingPlayerIds ?? 0,
    parsedRecords: records,
    records: published ? records : [],
    experimentSnapshot,
    problems,
  };
}

function projectRecords(
  input: { source: ResearchSource; repoRoot: string; label: "A" | "B"; cutoff: string },
  loaded: Array<{ requestedPage: number; page: ProviderPlayerPage; stored: StoredExperimentPage }>,
): ResearchPlayerRecord[] {
  const seen = new Set<string>();
  const records: ResearchPlayerRecord[] = [];
  const ordered = [...loaded].sort((left, right) => left.requestedPage - right.requestedPage);
  for (const entry of ordered) {
    const rows = Array.isArray(entry.page.data) ? entry.page.data : [];
    for (const raw of rows) {
      const normalized = normalizeLeaguePlayer(raw);
      const parsed = playerFromProviderRecord(raw, "PROVIDER_PAGE");
      if (!normalized || !parsed.player) {
        continue;
      }
      if (seen.has(normalized.externalPlayerId)) {
        continue;
      }
      seen.add(normalized.externalPlayerId);
      const rawRecord = raw as Record<string, unknown>;
      const membership = projectMembership({
        rawClubTeamId: rawIdentifier(rawRecord.club_team_id),
        rawLoanTeamId: rawIdentifier(rawRecord.club_team_2_id),
        normalizedClubTeamId: normalized.clubTeamId,
        normalizedLoanTeamId: normalized.loanTeamId,
      });
      const statistics = {
        appearances: parsed.player.appearances,
        minutesPlayed: parsed.player.minutesPlayed,
        minutesHome: parsed.player.minutesHome,
        minutesAway: parsed.player.minutesAway,
        goals: parsed.player.goals,
        assists: parsed.player.assists,
        yellowCards: parsed.player.yellowCards,
        redCards: parsed.player.redCards,
        cleanSheets: parsed.player.cleanSheets,
        goalsConceded: parsed.player.goalsConceded,
        lastMatchAt: parsed.player.lastMatchAt,
      };
      records.push({
        provider: "footystats",
        providerPlayerId: normalized.externalPlayerId,
        providerSeasonId: input.source.providerSeasonId,
        competitionKey: input.source.competitionKey,
        competitionName: input.source.competitionName,
        seasonName: input.source.seasonName,
        providerCompetitionId: rawIdentifier(rawRecord.competition_id),
        internalPlayerId: null,
        identityMapping: "NOT_JOINED_PRODUCTION_TABLES_WERE_NOT_READ",
        playerName: normalized.name,
        nameMissing: normalized.nameMissing,
        teamId: null,
        providerTeamId: providerTeamId(membership),
        requestedCutoff: input.cutoff,
        maxTimeParameter: maxTimeQueryValue(input.cutoff),
        fetchedAt: entry.stored.fetchedAt,
        firstObservedAt: null,
        publishedAt: null,
        snapshotProvenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
        provenancePromoted: false,
        historicalValidationStatus: "UNVERIFIED",
        statistics,
        rawLastMatchTimestamp: rawUnix(rawRecord.last_match_timestamp),
        lastMatchTimestampInvalid: parsed.player.lastMatchTimestampInvalid,
        membership,
        normalizationIssues: normalized.issues,
        lineage: {
          sourceFile: toRepoRelative(input.repoRoot, entry.stored.path),
          sourcePage: entry.requestedPage,
          sourceChecksum: entry.stored.checksum,
          ingestionTimestamp: entry.stored.fetchedAt,
          researchDatasetVersion: RESEARCH_DATASET_VERSION,
        },
        trainingEligible: false,
        productionEligible: false,
      });
    }
  }
  return records.sort((left, right) => left.providerPlayerId.localeCompare(right.providerPlayerId));
}

export function populationClaim(coverage: SnapshotCoverage, includePartial: boolean): PopulationClaim {
  if (coverage === "COMPLETE") {
    return "COMPLETE";
  }
  if (includePartial && coverage !== "NOT_LOADED") {
    return "DIAGNOSTIC_PARTIAL";
  }
  return "WITHHELD_INCOMPLETE";
}

function missingPageNumbers(maxPage: number | null, loaded: number[]): number[] {
  if (maxPage === null || maxPage < 1) {
    return [];
  }
  const present = new Set(loaded);
  const missing: number[] = [];
  for (let page = 1; page <= maxPage; page += 1) {
    if (!present.has(page)) {
      missing.push(page);
    }
  }
  return missing;
}

function latestFetchedAt(values: string[]): string {
  return [...values].sort().at(-1) ?? values[0] ?? "";
}

function rawUnix(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function readEnvelope(filePath: string): Promise<{ provider: string | null; productionTablesWritten: unknown }> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as { provider?: unknown; productionTablesWritten?: unknown };
  return {
    provider: typeof parsed.provider === "string" ? parsed.provider : null,
    productionTablesWritten: parsed.productionTablesWritten,
  };
}

export function cutoffFileName(cutoff: string): string {
  return `${cutoff.replaceAll(":", "-")}.json`;
}

export function seasonOutputDirectory(outputDirectory: string, source: ResearchSource): string {
  return path.join(outputDirectory, source.competitionKey, source.seasonSlug);
}
