export interface ProviderTeamMapping {
  providerTeamId: string;
  teamId: string;
}

export type TeamResolutionStatus = "RESOLVED" | "UNRESOLVED" | "AMBIGUOUS" | "NOT_IN_SEASON";

export interface TeamResolution {
  status: TeamResolutionStatus;
  teamId: string | null;
}

/**
 * Exact provider-id mappings only. Name similarity is not a fallback, and a current-season squad is not used to fill a historical club.
 */
export function resolveProviderTeam(input: {
  providerTeamId: string;
  mappings: readonly ProviderTeamMapping[];
  seasonTeamIds: ReadonlySet<string>;
}): TeamResolution {
  const matches = input.mappings.filter((mapping) => mapping.providerTeamId === input.providerTeamId && mapping.teamId);
  const teamIds = [...new Set(matches.map((mapping) => mapping.teamId))];
  if (teamIds.length === 0) {
    return { status: "UNRESOLVED", teamId: null };
  }
  if (teamIds.length > 1) {
    return { status: "AMBIGUOUS", teamId: null };
  }
  const teamId = teamIds[0] ?? null;
  if (!teamId || !input.seasonTeamIds.has(teamId)) {
    return { status: "NOT_IN_SEASON", teamId: null };
  }
  return { status: "RESOLVED", teamId };
}

export function indexMappings(mappings: readonly ProviderTeamMapping[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const mapping of mappings) {
    const existing = index.get(mapping.providerTeamId) ?? [];
    if (!existing.includes(mapping.teamId)) {
      existing.push(mapping.teamId);
    }
    index.set(mapping.providerTeamId, existing);
  }
  return index;
}

export function resolveIndexedTeam(providerTeamId: string, index: ReadonlyMap<string, readonly string[]>, seasonTeamIds: ReadonlySet<string>): TeamResolution {
  const teamIds = index.get(providerTeamId) ?? [];
  if (teamIds.length === 0) {
    return { status: "UNRESOLVED", teamId: null };
  }
  if (teamIds.length > 1) {
    return { status: "AMBIGUOUS", teamId: null };
  }
  const teamId = teamIds[0] ?? null;
  if (!teamId || !seasonTeamIds.has(teamId)) {
    return { status: "NOT_IN_SEASON", teamId: null };
  }
  return { status: "RESOLVED", teamId };
}
