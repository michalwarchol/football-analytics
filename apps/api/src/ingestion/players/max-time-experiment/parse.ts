import { normalizeLeaguePlayer } from "../normalize.js";
import type { ExperimentPlayer, ExperimentSnapshot, PagePagination, SnapshotCoverage } from "./types.js";

export interface ProviderPlayerPage {
  data?: unknown;
  pager?: {
    current_page?: number;
    max_page?: number;
    results_per_page?: number;
    total_results?: number;
  };
}

export function playerFromProviderRecord(record: unknown, observationSource: ExperimentPlayer["observationSource"]): {
  player: ExperimentPlayer | null;
  missingId: boolean;
} {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { player: null, missingId: true };
  }
  const raw = record as Record<string, unknown>;
  const normalized = normalizeLeaguePlayer(record);
  if (!normalized) {
    return { player: null, missingId: true };
  }
  const detailed = detailedRecord(raw.detailed);
  return {
    missingId: false,
    player: {
      externalPlayerId: normalized.externalPlayerId,
      appearances: normalized.statistics.appearances,
      minutesPlayed: normalized.statistics.minutesPlayed,
      minutesHome: normalized.statistics.minutesHome,
      minutesAway: normalized.statistics.minutesAway,
      goals: normalized.statistics.goals,
      assists: normalized.statistics.assists,
      yellowCards: normalized.statistics.yellowCards,
      redCards: normalized.statistics.redCards,
      cleanSheets: normalized.statistics.cleanSheets,
      goalsConceded: normalized.statistics.goalsConceded,
      lastMatchAt: normalized.lastMatchAt,
      lastMatchTimestampInvalid: timestampInvalid(raw.last_match_timestamp),
      clubTeamId: normalized.clubTeamId,
      loanTeamId: normalized.loanTeamId,
      detailedKeys: Object.keys(detailed).sort(),
      issues: normalized.issues,
      observationSource,
    },
  };
}

export function snapshotFromLeaguePlayersPage(input: {
  label: "A" | "B";
  requestedCutoff: string;
  maxTimeParameter: string;
  fetchedAt: string;
  page: ProviderPlayerPage;
}): ExperimentSnapshot {
  const parsed = collectPlayers(Array.isArray(input.page.data) ? input.page.data : [], "PROVIDER_PAGE");
  const pagination = paginationFrom(input.page, parsed.players.length, Array.isArray(input.page.data) ? input.page.data.length : 0);
  return {
    label: input.label,
    role: "REQUESTED_MAX_TIME",
    requestedCutoff: input.requestedCutoff,
    maxTimeParameter: input.maxTimeParameter,
    fetchedAt: input.fetchedAt,
    firstObservedAt: input.fetchedAt,
    publishedAt: null,
    provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
    semantics: "UNVERIFIED",
    coverage: coverageForRequestedPage(pagination),
    pageRequested: 1,
    pagesLoaded: [1],
    pageAudits: [{ ...pagination, requestedPage: 1 }],
    pagination,
    players: parsed.players,
    missingPlayerIds: parsed.missingPlayerIds,
    duplicatePlayerIds: parsed.duplicatePlayerIds,
    identityMismatches: parsed.identityMismatches,
    providerRequest: true,
  };
}

export function collectPlayers(
  records: unknown[],
  observationSource: ExperimentPlayer["observationSource"],
  expectedIds?: ReadonlyMap<number, string>,
): {
  players: ExperimentPlayer[];
  missingPlayerIds: number;
  duplicatePlayerIds: string[];
  identityMismatches: string[];
} {
  const players: ExperimentPlayer[] = [];
  const seen = new Set<string>();
  const duplicatePlayerIds: string[] = [];
  const identityMismatches: string[] = [];
  let missingPlayerIds = 0;
  records.forEach((record, index) => {
    const parsed = playerFromProviderRecord(record, observationSource);
    if (!parsed.player) {
      missingPlayerIds += 1;
      return;
    }
    const expected = expectedIds?.get(index);
    if (expected && expected !== parsed.player.externalPlayerId) {
      identityMismatches.push(`${expected}->${parsed.player.externalPlayerId}`);
    }
    if (seen.has(parsed.player.externalPlayerId)) {
      duplicatePlayerIds.push(parsed.player.externalPlayerId);
      return;
    }
    seen.add(parsed.player.externalPlayerId);
    players.push(parsed.player);
  });
  return { players, missingPlayerIds, duplicatePlayerIds, identityMismatches };
}

function paginationFrom(page: ProviderPlayerPage, uniquePlayers: number, returnedCount: number): PagePagination {
  const pager = page.pager;
  return {
    currentPage: numberOrNull(pager?.current_page),
    maxPage: numberOrNull(pager?.max_page),
    resultsPerPage: numberOrNull(pager?.results_per_page),
    totalResults: numberOrNull(pager?.total_results),
    returnedCount: Array.isArray(page.data) ? returnedCount : uniquePlayers,
  };
}

export function buildStoredCurrentSnapshot(input: {
  players: ExperimentPlayer[];
  missingPlayerIds: number;
  duplicatePlayerIds: string[];
  identityMismatches: string[];
  fetchedAt: string | null;
  firstObservedAt: string | null;
  publishedAt: string | null;
  pagesCompleted: number | null;
  pagesExpected: number | null;
  checkpointComplete: boolean;
}): ExperimentSnapshot {
  const complete =
    input.checkpointComplete &&
    input.pagesExpected !== null &&
    input.pagesCompleted !== null &&
    input.pagesExpected > 0 &&
    input.pagesCompleted === input.pagesExpected;
  return {
    label: "C",
    role: "STORED_CURRENT_OBSERVATION",
    requestedCutoff: null,
    maxTimeParameter: null,
    fetchedAt: input.fetchedAt,
    firstObservedAt: input.firstObservedAt,
    publishedAt: input.publishedAt,
    provenance: "CURRENT_OBSERVATION",
    semantics: "UNVERIFIED",
    coverage: input.players.length === 0 ? "NOT_LOADED" : complete ? "STORED_COMPLETE" : "STORED_PARTIAL",
    pageRequested: null,
    pagesLoaded: [],
    pageAudits: [],
    pagination: {
      currentPage: null,
      maxPage: input.pagesExpected,
      resultsPerPage: null,
      totalResults: null,
      returnedCount: input.players.length,
    },
    players: input.players,
    missingPlayerIds: input.missingPlayerIds,
    duplicatePlayerIds: input.duplicatePlayerIds,
    identityMismatches: input.identityMismatches,
    providerRequest: false,
  };
}

export function snapshotFromLeaguePlayersPages(input: {
  label: "A" | "B";
  requestedCutoff: string;
  maxTimeParameter: string;
  fetchedAt: string;
  firstObservedAt: string;
  pages: Array<{ requestedPage: number; page: ProviderPlayerPage }>;
}): ExperimentSnapshot {
  const ordered = [...input.pages].sort((left, right) => left.requestedPage - right.requestedPage);
  const audits = ordered.map((entry) => ({
    ...paginationFrom(entry.page, 0, Array.isArray(entry.page.data) ? entry.page.data.length : 0),
    requestedPage: entry.requestedPage,
  }));
  const parsed = collectPlayers(
    ordered.flatMap((entry) => (Array.isArray(entry.page.data) ? entry.page.data : [])),
    "PROVIDER_PAGE",
  );
  let coverage = coverageForPages(audits);
  const totalResults = audits[0]?.totalResults ?? null;
  if (
    coverage === "COMPLETE" &&
    (parsed.duplicatePlayerIds.length > 0 ||
      parsed.missingPlayerIds > 0 ||
      (totalResults !== null && parsed.players.length !== totalResults))
  ) {
    coverage = "INCONSISTENT";
  }
  const fetchedTimes = [input.firstObservedAt, input.fetchedAt].sort();
  return {
    label: input.label,
    role: "REQUESTED_MAX_TIME",
    requestedCutoff: input.requestedCutoff,
    maxTimeParameter: input.maxTimeParameter,
    fetchedAt: fetchedTimes.at(-1) ?? input.fetchedAt,
    firstObservedAt: fetchedTimes[0] ?? input.firstObservedAt,
    publishedAt: null,
    provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
    semantics: "UNVERIFIED",
    coverage,
    pageRequested: ordered.length === 1 ? ordered[0]?.requestedPage ?? null : null,
    pagesLoaded: ordered.map((entry) => entry.requestedPage),
    pageAudits: audits,
    pagination: {
      currentPage: audits.length === 1 ? audits[0]?.currentPage ?? null : null,
      maxPage: audits[0]?.maxPage ?? null,
      resultsPerPage: audits[0]?.resultsPerPage ?? null,
      totalResults,
      returnedCount: audits.reduce((sum, page) => sum + page.returnedCount, 0),
    },
    players: [...parsed.players].sort((left, right) => left.externalPlayerId.localeCompare(right.externalPlayerId)),
    missingPlayerIds: parsed.missingPlayerIds,
    duplicatePlayerIds: parsed.duplicatePlayerIds,
    identityMismatches: parsed.identityMismatches,
    providerRequest: true,
  };
}

export function coverageForPages(pages: PagePagination[]): SnapshotCoverage {
  if (pages.length === 0) {
    return "NOT_LOADED";
  }
  const maxPage = pages[0]?.maxPage ?? null;
  if (pages.some((page) => page.currentPage === null || page.maxPage === null || page.maxPage !== maxPage)) {
    return "INCONSISTENT";
  }
  if (maxPage === null || maxPage < 1) {
    return "INCONSISTENT";
  }
  const totals = new Set(pages.map((page) => page.totalResults));
  if (totals.size > 1) {
    return "INCONSISTENT";
  }
  if (pages.some((page) => page.currentPage !== (page.requestedPage ?? page.currentPage))) {
    return "INCONSISTENT";
  }
  if (pages.some((page) => page.resultsPerPage !== null && page.returnedCount > page.resultsPerPage)) {
    return "INCONSISTENT";
  }
  const loaded = pages.map((page) => page.requestedPage ?? page.currentPage);
  if (loaded.some((page) => page === null) || new Set(loaded).size !== loaded.length) {
    return "INCONSISTENT";
  }
  const present = new Set(loaded);
  if (maxPage === 1) {
    return present.has(1) ? coverageForRequestedPage(pages[0] ?? null) : "INCONSISTENT";
  }
  const complete = Array.from({ length: maxPage }, (_, index) => index + 1).every((page) => present.has(page));
  if (!complete) {
    return present.size === 1 && present.has(1) ? "PAGE_1_ONLY" : "PARTIAL_PAGES";
  }
  const total = pages[0]?.totalResults ?? null;
  const returned = pages.reduce((sum, page) => sum + page.returnedCount, 0);
  if (total !== null && returned !== total) {
    return "INCONSISTENT";
  }
  return "COMPLETE";
}

export function coverageForRequestedPage(pagination: PagePagination | null): SnapshotCoverage {
  if (!pagination || pagination.currentPage === null || pagination.maxPage === null) {
    return "INCONSISTENT";
  }
  if (pagination.currentPage !== 1 || pagination.maxPage < pagination.currentPage) {
    return "INCONSISTENT";
  }
  if (
    pagination.resultsPerPage !== null &&
    pagination.returnedCount > pagination.resultsPerPage
  ) {
    return "INCONSISTENT";
  }
  if (pagination.maxPage === 1) {
    if (pagination.totalResults !== null && pagination.totalResults !== pagination.returnedCount) {
      return "INCONSISTENT";
    }
    return "COMPLETE";
  }
  return "PAGE_1_ONLY";
}

function detailedRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function timestampInvalid(value: unknown): boolean {
  if (value === undefined || value === null || value === "" || value === 0) {
    return false;
  }
  return typeof value !== "number" || !Number.isInteger(value) || value < 0;
}

function numberOrNull(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
