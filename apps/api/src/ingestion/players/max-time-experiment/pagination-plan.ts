import { maxTimeQueryValue } from "./format.js";
import type { ExperimentInventory, StoredExperimentPage } from "./inventory.js";
import { CURRENT_SEASON_SCOPE, type ExperimentScope } from "./scope.js";

export interface PlannedPageRequest {
  label: "A" | "B";
  seasonId: string;
  page: number;
  maxTime: number;
  maxTimeParameter: string;
  requestedCutoff: string;
}

export interface PaginationPlan {
  scope: {
    competitionName: "Premier League";
    country: "England";
    seasonName: string;
    providerSeasonId: string | null;
    automaticExpansion: false;
    refreshCompletedPages: false;
  };
  availableResponses: Array<{
    label: "A" | "B";
    page: number;
    seasonId: string;
    checksum: string;
    requestedCutoff: string;
    maxTimeParameter: string;
    maxPage: number | null;
    totalResults: number | null;
    returnedCount: number | null;
    path: string;
  }>;
  missingPages: PlannedPageRequest[];
  newSuccessfulRequestsRequired: number;
  maxAttemptsPerRequest: 2;
  maxHttpAttemptsIncludingRetries: number;
  applicableBudget: {
    successfulRequestCap: number;
    maxAttemptsPerRequest: 2;
    httpRequestCap: number;
    configured: boolean;
    exceedsBudget: boolean;
    refreshCompletedPages: false;
  };
  blockedReason: string | null;
  laterPagesDiscovered: boolean;
  expectedRawPattern: string;
}

const LABELS = ["A", "B"] as const;

export function planHistoricalPages(input: {
  inventory: ExperimentInventory;
  seasonId: string | null;
  configuredBudget?: number;
  scope?: ExperimentScope;
}): PaginationPlan {
  const scope = input.scope ?? CURRENT_SEASON_SCOPE;
  const seasonPages = input.seasonId ? input.inventory.pages.filter((page) => page.seasonId === input.seasonId) : [];
  const available = seasonPages.map(summarize);
  const blocked = [...input.inventory.problems];
  const missing: PlannedPageRequest[] = [];
  let laterPagesDiscovered = false;
  if (!input.seasonId) {
    blocked.push(`${scope.competitionName} ${scope.seasonName} has no provider season id. No additional competition was added.`);
  } else {
    // Rejected files stay out of inventory.pages, so their slots remain missing.
    // The problem list still blocks execution and prevents a silent refetch.
    for (const label of LABELS) {
      const labelPages = seasonPages.filter((page) => page.label === label);
      const page1 = labelPages.find((page) => page.page === 1);
      if (!page1) {
        missing.push(requestFor(label, input.seasonId, 1, scope));
        continue;
      }
      const discovered = discoverLaterPages(label, input.seasonId, page1, labelPages, scope);
      if (discovered.blocked) {
        blocked.push(discovered.blocked);
        continue;
      }
      laterPagesDiscovered = true;
      missing.push(...discovered.missing);
    }
  }
  const required = missing.length;
  const configured = input.configuredBudget;
  const cap = configured ?? required;
  return {
    scope: {
      competitionName: scope.competitionName,
      country: scope.country,
      seasonName: scope.seasonName,
      providerSeasonId: input.seasonId,
      automaticExpansion: false,
      refreshCompletedPages: false,
    },
    availableResponses: available,
    missingPages: missing,
    newSuccessfulRequestsRequired: required,
    maxAttemptsPerRequest: 2,
    maxHttpAttemptsIncludingRetries: required * 2,
    applicableBudget: {
      successfulRequestCap: cap,
      maxAttemptsPerRequest: 2,
      httpRequestCap: cap * 2,
      configured: configured !== undefined,
      exceedsBudget: configured !== undefined && required > configured,
      refreshCompletedPages: false,
    },
    blockedReason: blocked.length > 0 ? blocked.join(" ") : null,
    laterPagesDiscovered,
    expectedRawPattern: "{A|B}-{max_time}-page{n}-{sha256}.json",
  };
}

export function pageRequestKey(request: { seasonId: string; page: number; maxTime: number }): string {
  return `${request.seasonId}:${request.page}:${request.maxTime}`;
}

function discoverLaterPages(
  label: "A" | "B",
  seasonId: string,
  page1: StoredExperimentPage,
  labelPages: StoredExperimentPage[],
  scope: ExperimentScope,
): { missing: PlannedPageRequest[]; blocked: string | null } {
  const pagination = page1.pagination;
  if (!pagination || pagination.currentPage !== 1 || pagination.maxPage === null || pagination.maxPage < 1) {
    return { missing: [], blocked: `${label} page 1 has no usable pager. Later pages were not invented.` };
  }
  if (
    pagination.resultsPerPage !== null &&
    pagination.totalResults !== null &&
    pagination.totalResults > pagination.maxPage * pagination.resultsPerPage
  ) {
    return {
      missing: [],
      blocked: `${label} reports more players than max_page can hold. No extra page was added.`,
    };
  }
  const missing: PlannedPageRequest[] = [];
  for (let page = 2; page <= pagination.maxPage; page += 1) {
    if (!labelPages.some((candidate) => candidate.page === page)) {
      missing.push(requestFor(label, seasonId, page, scope));
    }
  }
  return { missing, blocked: null };
}

function requestFor(label: "A" | "B", seasonId: string, page: number, scope: ExperimentScope): PlannedPageRequest {
  const requestedCutoff = label === "A" ? scope.cutoffA : scope.cutoffB;
  const maxTimeParameter = maxTimeQueryValue(requestedCutoff);
  return {
    label,
    seasonId,
    page,
    maxTime: Number(maxTimeParameter),
    maxTimeParameter,
    requestedCutoff,
  };
}

function summarize(page: StoredExperimentPage): PaginationPlan["availableResponses"][number] {
  return {
    label: page.label,
    page: page.page,
    seasonId: page.seasonId,
    checksum: page.checksum,
    requestedCutoff: page.requestedCutoff,
    maxTimeParameter: page.maxTimeParameter,
    maxPage: page.pagination?.maxPage ?? null,
    totalResults: page.pagination?.totalResults ?? null,
    returnedCount: page.pagination?.returnedCount ?? null,
    path: page.path,
  };
}
