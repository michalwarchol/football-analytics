import type { StrategyFixture } from "./fixtures.js";
import { ageDays, parseInstant, predictionCutoffIso, round2 } from "./time.js";

export interface SnapshotRef {
  competitionKey: string;
  seasonName: string;
  requestedCutoff: string;
}

export interface SelectedSnapshot {
  requestedCutoff: string | null;
  ageDays: number | null;
  covered: boolean;
}

/**
 * Latest snapshot whose instant is strictly before the prediction cutoff.
 * A snapshot at the cutoff is later information and is not selected.
 * Snapshots are not interpolated. Kickoff time is not a candidate.
 */
export function selectSnapshot(snapshotInstants: readonly string[], predictionCutoff: string): string | null {
  const cutoff = parseInstant(predictionCutoff);
  let best: number | null = null;
  for (const instant of snapshotInstants) {
    const time = parseInstant(instant);
    if (time >= cutoff) {
      continue;
    }
    if (best === null || time > best) {
      best = time;
    }
  }
  return best === null ? null : new Date(best).toISOString();
}

export function selectAsOf(input: {
  snapshots: readonly SnapshotRef[];
  fixture: Pick<StrategyFixture, "competitionKey" | "seasonName" | "kickoffTime">;
  cutoffHours: number;
}): SelectedSnapshot {
  const predictionCutoff = predictionCutoffIso(input.fixture.kickoffTime, input.cutoffHours);
  const ownSeason = input.snapshots
    .filter((snapshot) => snapshot.competitionKey === input.fixture.competitionKey && snapshot.seasonName === input.fixture.seasonName)
    .map((snapshot) => snapshot.requestedCutoff);
  const selected = selectSnapshot(ownSeason, predictionCutoff);
  if (!selected) {
    return { requestedCutoff: null, ageDays: null, covered: false };
  }
  return {
    requestedCutoff: selected,
    ageDays: ageDays(parseInstant(selected), parseInstant(predictionCutoff)),
    covered: true,
  };
}

export function isOlderThan(age: number | null, days: number): boolean {
  return age !== null && age > days;
}

export function formatAge(age: number | null): number | null {
  return age === null ? null : round2(age);
}
