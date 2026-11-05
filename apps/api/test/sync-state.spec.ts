import { describe, expect, it } from "vitest";
import { describeCompetitionSync, syncAgeHours, type SyncCheckpointView } from "../src/ingestion/current/sync-state.js";

function checkpoint(overrides: Partial<SyncCheckpointView> = {}): SyncCheckpointView {
  return {
    competitionExternalId: "Spain::La Liga",
    seasonExternalId: "17199",
    category: "MATCHES",
    configFingerprint: "current",
    status: "COMPLETED",
    startedAt: "2026-11-05T11:10:07.724Z",
    completedAt: "2026-11-05T11:10:09.523Z",
    pagesCompleted: 1,
    lastError: null,
    summary: {
      lastSuccessfulValidatedFetchAt: "2026-11-05T11:10:07.729Z",
      lastSuccessfulCompleteSyncAt: "2026-11-05T11:10:09.523Z",
      lastChangedDataAt: "2026-11-02T22:54:08.982Z",
      requestCount: 1,
    },
    attempts: [
      {
        status: "COMPLETED",
        startedAt: "2026-11-05T11:10:07.724Z",
        completedAt: "2026-11-05T11:10:09.523Z",
        pagesFetched: 1,
        errorMessage: null,
      },
    ],
    ...overrides,
  };
}

describe("competition synchronization state", () => {
  it("uses the complete sync time when fixture data did not change", () => {
    const state = describeCompetitionSync([
      checkpoint(),
      checkpoint({ category: "MATCH_STATISTICS" }),
      checkpoint({ category: "TEAM_STATISTICS" }),
    ]);
    expect(state.completionState).toBe("COMPLETED");
    expect(state.lastSuccessfulCompleteSyncAt).toBe("2026-11-05T11:10:09.523Z");
    expect(state.lastSuccessfulValidatedFetchAt).toBe("2026-11-05T11:10:07.729Z");
    expect(state.requestCount).toBe(1);
    expect(state.providerSeasonId).toBe("17199");
    expect(state.error).toBeNull();
  });

  it("keeps the previous success when the latest attempt fails or is partial", () => {
    const failed = describeCompetitionSync([
      checkpoint({
        status: "FAILED",
        completedAt: "2026-11-05T12:00:00.000Z",
        lastError: "FootyStats temporary failure (429): slow down",
        summary: {
          lastSuccessfulValidatedFetchAt: "2026-11-03T00:06:51.464Z",
          lastSuccessfulCompleteSyncAt: "2026-11-03T00:06:51.464Z",
          completionState: "FAILED",
        },
        attempts: [
          {
            status: "FAILED",
            startedAt: "2026-11-05T12:00:00.000Z",
            completedAt: "2026-11-05T12:00:01.000Z",
            pagesFetched: 0,
            errorMessage: "HTTP 429",
          },
          {
            status: "COMPLETED",
            startedAt: "2026-11-03T00:06:50.027Z",
            completedAt: "2026-11-03T00:06:51.464Z",
            pagesFetched: 1,
            errorMessage: null,
          },
        ],
      }),
    ]);
    expect(failed.completionState).toBe("FAILED");
    expect(failed.lastSuccessfulCompleteSyncAt).toBe("2026-11-03T00:06:51.464Z");
    expect(failed.error).toContain("429");

    const partial = describeCompetitionSync([
      checkpoint({
        status: "PARTIAL",
        pagesCompleted: 0,
        summary: null,
        completedAt: "2026-11-05T11:10:09.523Z",
        attempts: [
          {
            status: "PARTIAL",
            startedAt: "2026-11-05T11:10:07.724Z",
            completedAt: "2026-11-05T11:10:09.523Z",
            pagesFetched: 1,
            errorMessage: "Fetched 1 of 3 pages.",
          },
        ],
      }),
    ]);
    expect(partial.completionState).toBe("PARTIAL");
    expect(partial.lastSuccessfulCompleteSyncAt).toBeNull();
    expect(partial.lastSuccessfulValidatedFetchAt).toBeNull();
  });

  it("does not let one competition's checkpoint answer for another", () => {
    const laLiga = describeCompetitionSync([checkpoint()]);
    const serieA = describeCompetitionSync([
      checkpoint({
        competitionExternalId: "Italy::Serie A",
        seasonExternalId: "17084",
        summary: null,
        status: "COMPLETED",
        completedAt: "2026-11-02T22:54:16.005Z",
      }),
    ]);
    expect(laLiga.providerSeasonId).toBe("17199");
    expect(serieA.providerSeasonId).toBe("17084");
    expect(serieA.lastSuccessfulCompleteSyncAt).toBe("2026-11-02T22:54:16.005Z");
    expect(laLiga.lastSuccessfulCompleteSyncAt).not.toBe(serieA.lastSuccessfulCompleteSyncAt);
  });

  it("reports small clock ordering separately from a large future timestamp", () => {
    const reference = new Date("2026-11-05T11:10:04.475Z");
    const small = syncAgeHours(reference, "2026-11-05T11:10:10.673Z");
    expect(small.ageHours).toBe(0);
    expect(small.anomaly).toBe("within_clock_order_tolerance");
    const skewed = syncAgeHours(reference, "2026-11-05T14:10:04.475Z");
    expect(skewed.anomaly).toBe("clock_skew");
    expect(skewed.ageHours).toBeLessThan(0);
    const stale = syncAgeHours(reference, "2026-11-02T22:54:08.982Z");
    expect(stale.anomaly).toBeNull();
    expect(stale.ageHours).toBeGreaterThan(60);
    expect(stale.ageHours).toBeLessThan(61);
  });
});
