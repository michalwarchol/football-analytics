export type CheckpointRefreshStatus = "PENDING" | "RUNNING" | "PARTIAL" | "COMPLETED" | "FAILED" | null;

export interface CheckpointRefreshInput {
  seasonName: string;
  ongoingSeason: string;
  checkpointStatus: CheckpointRefreshStatus;
  refreshCompleted: boolean;
}

export interface CheckpointRefreshDecision {
  action: "FETCH" | "SKIP";
  reason: string;
}

/**
 * Historical completed seasons stay skipped.
 * The ongoing season is fetched again when refreshCompleted is true, even if its own checkpoint is COMPLETED.
 * A completed checkpoint for a different season is a different key and cannot suppress the ongoing season.
 */
export function classifyCheckpointRefresh(input: CheckpointRefreshInput): CheckpointRefreshDecision {
  const ongoing = input.seasonName === input.ongoingSeason;
  if (input.checkpointStatus !== "COMPLETED") {
    return {
      action: "FETCH",
      reason: ongoing
        ? "The ongoing season has no completed checkpoint, so fixtures and results are requested."
        : "A checkpoint that is not COMPLETED is resumed. It does not block any other season.",
    };
  }
  if (ongoing && input.refreshCompleted) {
    return {
      action: "FETCH",
      reason: "The ongoing season checkpoint is COMPLETED and refreshCompleted is set, so kickoff, status, and scores are refreshed.",
    };
  }
  if (!ongoing) {
    return {
      action: "SKIP",
      reason: "A completed historical season is not refetched by current-season sync and does not suppress the ongoing season.",
    };
  }
  return {
    action: "SKIP",
    reason: "The ongoing season checkpoint is COMPLETED and refreshCompleted is false, so this run does not call the provider.",
  };
}

export interface ObservationState {
  status: string;
  eventTime: string;
}

export interface FixtureChangeSummary {
  postponed: boolean;
  cancelled: boolean;
  rescheduled: boolean;
}

/** Kickoff changes are new observations. They do not allocate a second match id. */
export function classifyFixtureChanges(observations: ObservationState[]): FixtureChangeSummary {
  const kickoffs = new Set(observations.map((row) => row.eventTime));
  return {
    postponed: observations.some((row) => row.status === "POSTPONED"),
    cancelled: observations.some((row) => row.status === "CANCELLED" || row.status === "ABANDONED"),
    rescheduled: kickoffs.size > 1,
  };
}
