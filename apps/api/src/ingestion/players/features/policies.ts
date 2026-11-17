import { playerSnapshotUsableBeforeCutoff, type PlayerSnapshotProvenance } from "../provenance.js";
import type { SquadFeatureId } from "./constants.js";
import { computeSquadMath, type SquadMath, type SquadPlayerInput } from "./squad.js";

export type FeaturePolicy = "STRICT_VERIFIED" | "EXPLORATORY_RECONSTRUCTED";

export interface SquadEvaluation {
  values: Record<SquadFeatureId, number | null>;
  reasons: Record<SquadFeatureId, string | null>;
  primaryReason: string | null;
  coverageComplete: boolean;
  playersIncluded: number | null;
  top3PlayersIncluded: number | null;
  /** Diagnostic subset. It is not copied into the feature matrix. */
  partial: SquadMath | null;
  historicalMembershipVerified: boolean;
}

const PRODUCTION_PROVENANCE = new Set<PlayerSnapshotProvenance>([
  "VERIFIED_HISTORICAL_SNAPSHOT",
  "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
  "CURRENT_OBSERVATION",
  "UNKNOWN_PROVENANCE",
]);

/**
 * Mirrors `playerSnapshotUsableBeforeCutoff`. A requested cutoff is not passed in as `publishedAt`.
 * Reconstructed and unknown provenance return before the placeholder clock is read.
 */
export function strictTemporalFailure(input: {
  provenance: string;
  publishedAt: string | null;
  firstObservedAt: string | null;
  asOf: string | null;
  predictionCutoff: string;
}): string | null {
  if (!PRODUCTION_PROVENANCE.has(input.provenance as PlayerSnapshotProvenance)) {
    return "UNTRUSTWORTHY_TEMPORAL_PROVENANCE";
  }
  const provenance = input.provenance as PlayerSnapshotProvenance;
  if ((provenance === "CURRENT_OBSERVATION" || provenance === "VERIFIED_HISTORICAL_SNAPSHOT") && (!input.firstObservedAt || !input.publishedAt)) {
    return "UNTRUSTWORTHY_TEMPORAL_PROVENANCE";
  }
  const decision = playerSnapshotUsableBeforeCutoff({
    provenance,
    asOf: input.asOf ? new Date(input.asOf) : null,
    publishedAt: input.publishedAt ? new Date(input.publishedAt) : null,
    firstObservedAt: new Date(input.firstObservedAt ?? input.predictionCutoff),
    cutoff: new Date(input.predictionCutoff),
  });
  return decision.usable ? null : "UNTRUSTWORTHY_TEMPORAL_PROVENANCE";
}

export function evaluateSquad(input: {
  policy: FeaturePolicy;
  populationComplete: boolean;
  duplicatePlayerIds: boolean;
  snapshotHasAmbiguousTeamIdentity: boolean;
  snapshotHasUnresolvedTeamIdentity: boolean;
  snapshotHasTeamNotInSeason: boolean;
  snapshotHasUnresolvedMembership: boolean;
  multiClubWithheld: number;
  players: readonly SquadPlayerInput[];
  depthMinutes: number;
  temporalFailure: string | null;
  membershipVerified: boolean;
  clubSpecificStatisticsVerified: boolean;
  forcedReason?: string | null;
}): SquadEvaluation {
  if (input.forcedReason) {
    return blocked(input.forcedReason, 0, null, false);
  }
  const formation = formationReason(input);
  if (input.policy === "EXPLORATORY_RECONSTRUCTED") {
    if (formation) {
      const withheld = withheldMath(formation, input.players, input.depthMinutes);
      return blocked(formation, input.players.length, withheld, false);
    }
    const math = computeSquadMath(input.players, input.depthMinutes);
    return {
      values: math.values,
      reasons: math.reasons,
      primaryReason: null,
      coverageComplete: true,
      playersIncluded: math.playersIncluded,
      top3PlayersIncluded: math.top3PlayersIncluded,
      partial: null,
      historicalMembershipVerified: false,
    };
  }

  const strictReason = formation ?? input.temporalFailure ?? membershipReason(input.membershipVerified) ?? clubReason(input.clubSpecificStatisticsVerified);
  if (strictReason) {
    return blocked(strictReason, input.players.length, null, false);
  }
  const math = computeSquadMath(input.players, input.depthMinutes);
  return {
    values: math.values,
    reasons: math.reasons,
    primaryReason: null,
    coverageComplete: true,
    playersIncluded: math.playersIncluded,
    top3PlayersIncluded: math.top3PlayersIncluded,
    partial: null,
    historicalMembershipVerified: true,
  };
}

function formationReason(input: {
  populationComplete: boolean;
  duplicatePlayerIds: boolean;
  snapshotHasAmbiguousTeamIdentity: boolean;
  snapshotHasUnresolvedTeamIdentity: boolean;
  snapshotHasTeamNotInSeason: boolean;
  snapshotHasUnresolvedMembership: boolean;
  multiClubWithheld: number;
  players: readonly SquadPlayerInput[];
}): string | null {
  if (!input.populationComplete) {
    return "INCOMPLETE_PAGINATION";
  }
  if (input.duplicatePlayerIds) {
    return "INVALID_PLAYER_IDENTITY";
  }
  if (input.snapshotHasAmbiguousTeamIdentity) {
    return "AMBIGUOUS_TEAM_IDENTITY";
  }
  if (input.snapshotHasUnresolvedTeamIdentity) {
    return "UNRESOLVED_TEAM_IDENTITY";
  }
  if (input.snapshotHasTeamNotInSeason) {
    return "TEAM_NOT_IN_SEASON";
  }
  if (input.snapshotHasUnresolvedMembership) {
    return "UNRESOLVED_MEMBERSHIP";
  }
  if (input.multiClubWithheld > 0) {
    return "POTENTIAL_CROSS_CLUB_STATISTICS";
  }
  if (input.players.length === 0) {
    return "EMPTY_SQUAD";
  }
  return null;
}

function withheldMath(reason: string, players: readonly SquadPlayerInput[], depthMinutes: number): SquadMath | null {
  if ((reason !== "UNRESOLVED_MEMBERSHIP" && reason !== "POTENTIAL_CROSS_CLUB_STATISTICS") || players.length === 0) {
    return null;
  }
  return computeSquadMath(players, depthMinutes);
}

function membershipReason(verified: boolean): string | null {
  return verified ? null : "HISTORICAL_MEMBERSHIP_UNVERIFIED";
}

function clubReason(verified: boolean): string | null {
  return verified ? null : "NOT_CLUB_SPECIFIC";
}

function blocked(reason: string, playersIncluded: number, partial: SquadMath | null, historicalMembershipVerified: boolean): SquadEvaluation {
  const math = computeSquadMath([], 0);
  for (const feature of Object.keys(math.reasons) as Array<keyof SquadMath["reasons"]>) {
    math.reasons[feature] = reason;
    math.values[feature] = null;
  }
  return {
    values: math.values,
    reasons: math.reasons,
    primaryReason: reason,
    coverageComplete: false,
    playersIncluded: playersIncluded === 0 ? 0 : playersIncluded,
    top3PlayersIncluded: null,
    partial,
    historicalMembershipVerified,
  };
}
