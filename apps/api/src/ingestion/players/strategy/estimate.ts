import {
  ASSUMED_BYTES_PER_PAGE,
  ASSUMED_PAGES_PER_SNAPSHOT,
  CONFIGURED_MAX_RETRIES,
  OBSERVED_PAGINATION_NOTE,
  RETRIES_PER_NEW_PAGE,
  STORED_SNAPSHOTS,
  type StoredSnapshot,
} from "./constants.js";
import type { PlannedSnapshot } from "./schedules.js";

export interface RequestEstimate {
  snapshots: number;
  assumedPagesPerUncachedSnapshot: number;
  observedPaginationNote: string;
  cachedSnapshotsOnThisGrid: number;
  cachedPagesReused: number;
  storedSnapshotsNotOnThisGrid: StoredSnapshot[];
  newSuccessfulRequests: number;
  maximumHttpAttemptsIncludingOneRetry: number;
  configuredMaxRetriesNotUsed: number;
  httpAttemptsIfConfiguredMaxRetriesWereUsed: number;
  storageBytesForNewPages: number;
  authorized: false;
  estimateNotObservedPager: true;
}

export function estimateRequests(input: {
  planned: readonly PlannedSnapshot[];
  /** Snapshots that may be reused. Historical plans pass the 2016/2017–2025/2026 cache only. */
  cache?: readonly StoredSnapshot[];
}): RequestEstimate {
  const cache = input.cache ?? STORED_SNAPSHOTS;
  let cachedSnapshots = 0;
  let cachedPages = 0;
  let newPages = 0;
  const used = new Set<string>();
  for (const snapshot of input.planned) {
    const hit = cache.find(
      (stored) =>
        stored.complete &&
        stored.competitionKey === snapshot.competitionKey &&
        stored.seasonName === snapshot.seasonName &&
        stored.requestedCutoff === snapshot.requestedCutoff,
    );
    if (hit) {
      cachedSnapshots += 1;
      cachedPages += hit.pages;
      used.add(cacheKey(hit));
    } else {
      newPages += ASSUMED_PAGES_PER_SNAPSHOT;
    }
  }
  const attempts = newPages * (1 + RETRIES_PER_NEW_PAGE);
  return {
    snapshots: input.planned.length,
    assumedPagesPerUncachedSnapshot: ASSUMED_PAGES_PER_SNAPSHOT,
    observedPaginationNote: OBSERVED_PAGINATION_NOTE,
    cachedSnapshotsOnThisGrid: cachedSnapshots,
    cachedPagesReused: cachedPages,
    storedSnapshotsNotOnThisGrid: cache.filter((stored) => !used.has(cacheKey(stored))),
    newSuccessfulRequests: newPages,
    maximumHttpAttemptsIncludingOneRetry: attempts,
    configuredMaxRetriesNotUsed: CONFIGURED_MAX_RETRIES,
    httpAttemptsIfConfiguredMaxRetriesWereUsed: newPages * (1 + CONFIGURED_MAX_RETRIES),
    storageBytesForNewPages: newPages * ASSUMED_BYTES_PER_PAGE,
    authorized: false,
    estimateNotObservedPager: true,
  };
}

function cacheKey(snapshot: StoredSnapshot): string {
  return `${snapshot.competitionKey}|${snapshot.seasonName}|${snapshot.requestedCutoff}`;
}
