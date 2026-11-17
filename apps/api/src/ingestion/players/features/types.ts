export interface FeatureFixture {
  competitionKey: string;
  competitionName: string;
  seasonName: string;
  matchId: string;
  kickoffTime: string;
  kickoffPrecision: string;
  status: string;
  homeTeamId: string;
  awayTeamId: string;
}

export interface FeaturePlayer {
  providerPlayerId: string;
  playerName?: string;
  providerTeamId: string | null;
  rawClubTeamId: string | null;
  membershipClassification: "OBSERVED_CLUB_IDENTIFIER" | "UNRESOLVED_MEMBERSHIP";
  suspectedClubChange: boolean;
  verifiedDatedMembership: boolean;
  goals: number | null;
  minutesPlayed: number | null;
  appearances: number | null;
  assists?: number | null;
  yellowCards?: number | null;
  redCards?: number | null;
  cleanSheets?: number | null;
  goalsConceded?: number | null;
  lastMatchAt: string | null;
  goalsInvalid: boolean;
  minutesInvalid: boolean;
}

export type SnapshotProvenanceLabel =
  | "VERIFIED_HISTORICAL_SNAPSHOT"
  | "RECONSTRUCTED_HISTORICAL_SNAPSHOT"
  | "CURRENT_OBSERVATION"
  | "UNKNOWN_PROVENANCE";

export interface FeatureSnapshot {
  competitionKey: string;
  competitionName: string;
  seasonName: string;
  requestedCutoff: string;
  populationClaim: "COMPLETE" | "DIAGNOSTIC_PARTIAL" | "WITHHELD_INCOMPLETE";
  snapshotProvenance: SnapshotProvenanceLabel;
  publishedAt: string | null;
  firstObservedAt: string | null;
  /** As-of boundary. For a reconstructed file this is the requested cutoff, not a publication time. */
  asOf: string | null;
  /**
   * Instant used to decide whether the snapshot is strictly before the prediction cutoff.
   * Reconstructed files use requestedCutoff. Prospective files use the observation clock, not requestedCutoff.
   */
  selectionInstant: string | null;
  clubSpecificStatisticsVerified: boolean;
  historicalMembershipVerified: boolean;
  sourceChecksums: string[];
  records: FeaturePlayer[];
}

export function seasonKey(competitionKey: string, seasonName: string): string {
  return `${competitionKey}|${seasonName}`;
}

export function isFinishedInstant(fixture: FeatureFixture): boolean {
  return fixture.status === "FINISHED" && fixture.kickoffPrecision === "INSTANT";
}
