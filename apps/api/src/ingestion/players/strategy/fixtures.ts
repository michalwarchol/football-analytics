export interface StrategyFixture {
  competitionKey: string;
  competitionName: string;
  country: string;
  seasonName: string;
  matchId: string;
  kickoffTime: string;
  kickoffPrecision: string;
  status: string;
}

export function isInstantKickoff(fixture: StrategyFixture): boolean {
  return fixture.kickoffPrecision === "INSTANT";
}

export function isWithdrawn(fixture: StrategyFixture): boolean {
  return fixture.status === "CANCELLED" || fixture.status === "ABANDONED";
}

export function isFinished(fixture: StrategyFixture): boolean {
  return fixture.status === "FINISHED";
}

export function isPostponed(fixture: StrategyFixture): boolean {
  return fixture.status === "POSTPONED";
}

export function leagueSeasonKey(fixture: Pick<StrategyFixture, "competitionKey" | "seasonName">): string {
  return `${fixture.competitionKey}|${fixture.seasonName}`;
}

export function groupByLeagueSeason(fixtures: StrategyFixture[]): Map<string, StrategyFixture[]> {
  const groups = new Map<string, StrategyFixture[]>();
  for (const fixture of fixtures) {
    const key = leagueSeasonKey(fixture);
    const existing = groups.get(key);
    if (existing) {
      existing.push(fixture);
    } else {
      groups.set(key, [fixture]);
    }
  }
  return groups;
}

/** Finished matches with a verified UTC kickoff. These define historical coverage. */
export function finishedInstant(fixtures: StrategyFixture[]): StrategyFixture[] {
  return fixtures.filter((fixture) => isInstantKickoff(fixture) && isFinished(fixture));
}

export function postponedInstant(fixtures: StrategyFixture[]): StrategyFixture[] {
  return fixtures.filter((fixture) => isInstantKickoff(fixture) && isPostponed(fixture));
}
