import type { ExperimentPlayer, ExperimentSnapshot } from "./types.js";

export const STATISTICAL_EXAMPLE_LIMIT = 50;

const CUMULATIVE_FIELDS = [
  "appearances",
  "minutesPlayed",
  "minutesHome",
  "minutesAway",
  "goals",
  "assists",
  "yellowCards",
  "redCards",
  "cleanSheets",
  "goalsConceded",
] as const;

type CumulativeField = (typeof CUMULATIVE_FIELDS)[number];

export interface PairStatisticalSummary {
  earlier: string;
  later: string;
  playersCompared: number;
  playersWithChangedStatistics: number;
  playersWithUnchangedStatistics: number;
  playersExcludedForMissingValues: number;
  fieldChanges: number;
}

export interface StatisticalSummary {
  playersCompared: number;
  playersWithChangedStatistics: number;
  playersWithUnchangedStatistics: number;
  playersExcludedForMissingValues: number;
  playersWithUncomparedFields: number;
  playersWithoutAppearances: number;
  playersAbsentFromAtLeastOneSnapshot: number;
  totalFieldChanges: number;
  changesByField: Record<string, number>;
  examplesReturned: number;
  examplesTruncated: boolean;
  exampleLimit: number;
  pairs: PairStatisticalSummary[];
}

interface ClassifiedPlayer {
  externalPlayerId: string;
  outcome: "changed" | "unchanged" | "excluded";
  fieldChanges: Array<{ field: string; description: string }>;
}

export function summarizeStatisticalChanges(snapshots: ExperimentSnapshot[]): {
  summary: StatisticalSummary;
  examples: string[];
} {
  const ordered = [...snapshots].sort((left, right) => left.label.localeCompare(right.label));
  const sharedIds = intersection(ordered);
  const classified = sharedIds.map((id) => classifyPlayer(id, ordered));
  const pairs = pairSummaries(ordered);
  const pairwise = pairs.reduce((sum, pair) => sum + pair.fieldChanges, 0);
  const examples = unique(pairs.flatMap((pair) => pairExamples(ordered, pair.earlier, pair.later))).sort();
  const changesByField: Record<string, number> = {};
  for (const pair of pairs) {
    for (const [field, count] of Object.entries(pair.changesByField)) {
      changesByField[field] = (changesByField[field] ?? 0) + count;
    }
  }
  return {
    summary: {
      playersCompared: sharedIds.length,
      playersWithChangedStatistics: classified.filter((player) => player.outcome === "changed").length,
      playersWithUnchangedStatistics: classified.filter((player) => player.outcome === "unchanged").length,
      playersExcludedForMissingValues: classified.filter((player) => player.outcome === "excluded").length,
      playersWithUncomparedFields: classified.filter((player) => playerHasUncomparedField(player.externalPlayerId, ordered)).length,
      playersWithoutAppearances: classified.filter((player) => playerHasZeroAppearances(player.externalPlayerId, ordered)).length,
      playersAbsentFromAtLeastOneSnapshot: idsInAny(ordered).filter((id) => !sharedIds.includes(id)).length,
      totalFieldChanges: pairwise,
      changesByField,
      examplesReturned: Math.min(examples.length, STATISTICAL_EXAMPLE_LIMIT),
      examplesTruncated: examples.length > STATISTICAL_EXAMPLE_LIMIT,
      exampleLimit: STATISTICAL_EXAMPLE_LIMIT,
      pairs: pairs.map(({ changesByField: _changes, examples: _examples, ...pair }) => pair),
    },
    examples: examples.slice(0, STATISTICAL_EXAMPLE_LIMIT),
  };
}

function pairSummaries(snapshots: ExperimentSnapshot[]): Array<PairStatisticalSummary & { changesByField: Record<string, number>; examples: string[] }> {
  const pairs = [];
  for (let index = 0; index < snapshots.length; index += 1) {
    for (let laterIndex = index + 1; laterIndex < snapshots.length; laterIndex += 1) {
      const earlier = snapshots[index];
      const later = snapshots[laterIndex];
      if (!earlier || !later) {
        continue;
      }
      const shared = intersection([earlier, later]);
      const classified = shared.map((id) => classifyPlayer(id, [earlier, later]));
      const changesByField: Record<string, number> = {};
      const examples: string[] = [];
      for (const player of classified) {
        for (const change of player.fieldChanges) {
          changesByField[change.field] = (changesByField[change.field] ?? 0) + 1;
          examples.push(change.description);
        }
      }
      pairs.push({
        earlier: earlier.label,
        later: later.label,
        playersCompared: shared.length,
        playersWithChangedStatistics: classified.filter((player) => player.outcome === "changed").length,
        playersWithUnchangedStatistics: classified.filter((player) => player.outcome === "unchanged").length,
        playersExcludedForMissingValues: classified.filter((player) => player.outcome === "excluded").length,
        fieldChanges: examples.length,
        changesByField,
        examples,
      });
    }
  }
  return pairs;
}

function pairExamples(snapshots: ExperimentSnapshot[], earlierLabel: string, laterLabel: string): string[] {
  const earlier = snapshots.find((snapshot) => snapshot.label === earlierLabel);
  const later = snapshots.find((snapshot) => snapshot.label === laterLabel);
  if (!earlier || !later) {
    return [];
  }
  return intersection([earlier, later]).flatMap((id) => classifyPlayer(id, [earlier, later]).fieldChanges.map((change) => change.description));
}

function classifyPlayer(externalPlayerId: string, snapshots: ExperimentSnapshot[]): ClassifiedPlayer {
  const players = snapshots.map((snapshot) => snapshot.players.find((player) => player.externalPlayerId === externalPlayerId));
  if (players.some((player) => !player)) {
    return { externalPlayerId, outcome: "excluded", fieldChanges: [] };
  }
  const present = players as ExperimentPlayer[];
  const fieldChanges: Array<{ field: string; description: string }> = [];
  let missing = false;
  let changed = false;
  for (const field of CUMULATIVE_FIELDS) {
    const state = numericState(present.map((player) => player[field]));
    if (state === "changed") {
      changed = true;
      fieldChanges.push({
        field,
        description: `${externalPlayerId}:${field}:${describeNumbers(present.map((player) => player[field]))}:${snapshots.map((snapshot) => snapshot.label).join("->")}`,
      });
    } else if (state === "missing") {
      missing = true;
    }
  }
  const lastMatch = valueState(present.map((player) => player.lastMatchAt));
  if (lastMatch === "changed") {
    changed = true;
    fieldChanges.push({
      field: "lastMatchAt",
      description: `${externalPlayerId}:lastMatchAt:${describeText(present.map((player) => player.lastMatchAt))}:${snapshots.map((snapshot) => snapshot.label).join("->")}`,
    });
  } else if (lastMatch === "missing") {
    missing = true;
  }
  const club = valueState(present.map((player) => player.clubTeamId));
  const loan = loanState(present.map((player) => player.loanTeamId));
  if (club === "changed" || loan === "changed") {
    changed = true;
    fieldChanges.push({
      field: "club",
      description: `${externalPlayerId}:club:${present.map((player) => `${player.clubTeamId ?? "null"}/${player.loanTeamId ?? "null"}`).join("->")}:${snapshots.map((snapshot) => snapshot.label).join("->")}`,
    });
  } else if (club === "missing") {
    missing = true;
  }
  return {
    externalPlayerId,
    outcome: changed ? "changed" : missing ? "excluded" : "unchanged",
    fieldChanges,
  };
}

function numericState(values: Array<number | null>): "missing" | "same" | "changed" {
  const present = values.filter((value): value is number => value !== null);
  if (present.length < values.length) {
    return present.length >= 2 && present.some((value) => value !== present[0]) ? "changed" : "missing";
  }
  return present.every((value) => value === present[0]) ? "same" : "changed";
}

function valueState(values: Array<string | null>): "missing" | "same" | "changed" {
  const present = values.filter((value): value is string => value !== null);
  if (present.length < values.length) {
    return present.length >= 2 && present.some((value) => value !== present[0]) ? "changed" : "missing";
  }
  return present.every((value) => value === present[0]) ? "same" : "changed";
}

function loanState(values: Array<string | null>): "missing" | "same" | "changed" {
  if (values.every((value) => value === null)) {
    return "same";
  }
  return valueState(values);
}

function playerHasUncomparedField(externalPlayerId: string, snapshots: ExperimentSnapshot[]): boolean {
  const players = snapshots.map((snapshot) => snapshot.players.find((player) => player.externalPlayerId === externalPlayerId));
  if (players.some((player) => !player)) {
    return true;
  }
  const present = players as ExperimentPlayer[];
  const missingCumulative = CUMULATIVE_FIELDS.some((field) => numericState(present.map((player) => player[field])) === "missing");
  return missingCumulative || valueState(present.map((player) => player.lastMatchAt)) === "missing" || valueState(present.map((player) => player.clubTeamId)) === "missing";
}

function playerHasZeroAppearances(externalPlayerId: string, snapshots: ExperimentSnapshot[]): boolean {
  const values = snapshots.map((snapshot) => snapshot.players.find((player) => player.externalPlayerId === externalPlayerId)?.appearances);
  return values.some((value) => value === 0);
}

function intersection(snapshots: ExperimentSnapshot[]): string[] {
  if (snapshots.length === 0) {
    return [];
  }
  const [first, ...rest] = snapshots;
  if (!first) {
    return [];
  }
  return first.players
    .map((player) => player.externalPlayerId)
    .filter((id) => rest.every((snapshot) => snapshot.players.some((player) => player.externalPlayerId === id)))
    .sort((left, right) => left.localeCompare(right));
}

function idsInAny(snapshots: ExperimentSnapshot[]): string[] {
  return unique(snapshots.flatMap((snapshot) => snapshot.players.map((player) => player.externalPlayerId)));
}

function describeNumbers(values: Array<number | null>): string {
  return values.map((value) => String(value)).join("->");
}

function describeText(values: Array<string | null>): string {
  return values.map((value) => value ?? "null").join("->");
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
