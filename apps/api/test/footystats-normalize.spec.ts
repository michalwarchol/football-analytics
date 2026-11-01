import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { normalizeFootyStatsMatches } from "../src/ingestion/footystats/normalize.js";
import { isProviderPlaceholderScore } from "../src/ingestion/footystats/unplayed-score.js";

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/ingestion/fixtures/footystats-league-matches-page.json",
);

const context = {
  competition: {
    externalId: "premier-league",
    name: "Premier League",
    country: "England",
    type: "LEAGUE" as const,
  },
  seasonExternalId: "1625",
  seasonName: "2018/2019",
  fetchedAt: "2026-10-31T12:00:00.000Z",
};

function loadMatches(): Record<string, unknown>[] {
  const payload = JSON.parse(readFileSync(fixturePath, "utf8")) as { data: Record<string, unknown>[] };
  return payload.data;
}

describe("FootyStats normalization", () => {
  it("normalizes the captured demonstration page without inventing missing fields", () => {
    const dataset = normalizeFootyStatsMatches(loadMatches(), context);
    expect(dataset.rejectedRecords).toBe(0);
    expect(dataset.matches).toHaveLength(2);
    expect(dataset.season.name).toBe("2018/2019");
    expect(dataset.teams.map((team) => team.name).sort()).toEqual([
      "Leicester City",
      "Manchester United",
      "Newcastle United",
      "Tottenham Hotspur",
    ]);

    const first = dataset.matches[0];
    expect(first?.externalId).toBe("453873");
    expect(first?.status).toBe("FINISHED");
    expect(first?.homeGoals).toBe(2);
    expect(first?.awayGoals).toBe(1);
    expect(first?.kickoffPrecision).toBe("INSTANT");
    expect(first?.venue).toBe("Old Trafford (Manchester)");
    const home = first?.statistics.find((stat) => stat.teamExternalId === "149");
    expect(home?.xG).toBe(1.12);
    expect(home?.xGA).toBe(1.33);
    expect(home?.shots).toBe(7);
    const fullTime = first?.odds.filter((odds) => odds.market === "1x2") ?? [];
    expect(fullTime.map((odds) => odds.selection).sort()).toEqual(["away", "draw", "home"]);
    expect(fullTime.every((odds) => odds.timingKnown === false && odds.capturedAt === null && odds.line === null)).toBe(
      true,
    );
    expect(fullTime.every((odds) => odds.period === "FULL_TIME" && odds.providerMarketId?.startsWith("odds_ft_"))).toBe(
      true,
    );
    const totals = first?.odds.filter((odds) => odds.market === "totals") ?? [];
    expect(totals.some((odds) => odds.selection === "over" && odds.line === 1.5)).toBe(true);
    expect(totals.some((odds) => odds.selection === "over" && odds.line === 2.5)).toBe(true);
    expect(totals.some((odds) => odds.selection === "under" && odds.line === 2.5)).toBe(true);
    expect(first?.odds.some((odds) => odds.market === "btts" && odds.selection === "yes" && odds.line === null)).toBe(
      true,
    );
    expect(first?.snapshots.every((snapshot) => snapshot.publishedAt === null && snapshot.availability === "UNKNOWN")).toBe(
      true,
    );
  });

  it("stores null expected goals when the provider omits them", () => {
    const [first] = loadMatches();
    expect(first).toBeDefined();
    const match = { ...first };
    delete match.team_a_xg;
    delete match.team_b_xg;
    const dataset = normalizeFootyStatsMatches([match], context);
    const stats = dataset.matches[0]?.statistics ?? [];
    expect(stats.length).toBeGreaterThan(0);
    expect(stats.every((stat) => stat.xG === null && stat.xGA === null)).toBe(true);
  });

  it("rejects duplicate ids, identical teams, invalid scores, and invalid kickoffs", () => {
    const [first] = loadMatches();
    expect(first).toBeDefined();
    const duplicate = normalizeFootyStatsMatches([first, first], context);
    expect(duplicate.matches).toHaveLength(1);
    expect(duplicate.issues.some((issue) => issue.code === "duplicate_match")).toBe(true);

    const sameTeams = { ...first, awayID: first.homeID };
    const invalidTeams = normalizeFootyStatsMatches([sameTeams], context);
    expect(invalidTeams.matches).toHaveLength(0);
    expect(invalidTeams.issues.some((issue) => issue.code === "invalid_record")).toBe(true);

    const badScore = normalizeFootyStatsMatches([{ ...first, id: 2, homeGoalCount: -1 }], context);
    expect(badScore.matches).toHaveLength(0);
    expect(badScore.issues.some((issue) => issue.code === "invalid_result")).toBe(true);

    const badDate = normalizeFootyStatsMatches(
      [{ ...first, id: 3, date_unix: Date.UTC(1800, 0, 1) / 1000 }],
      context,
    );
    expect(badDate.matches).toHaveLength(0);
    expect(badDate.issues.some((issue) => issue.code === "invalid_kickoff")).toBe(true);
  });

  it("drops the zero sentinel and reports prices that are not greater than 1", () => {
    const [first] = loadMatches();
    const dataset = normalizeFootyStatsMatches(
      [{ ...first, odds_ft_1: -2, odds_ft_x: 0, odds_ft_2: 1 }],
      context,
    );
    const fullTime = dataset.matches[0]?.odds.filter((odds) => odds.market === "1x2") ?? [];
    expect(fullTime).toEqual([]);
    expect(dataset.issues.some((issue) => issue.code === "invalid_odds" && issue.field === "odds_ft_1")).toBe(true);
    expect(dataset.issues.some((issue) => issue.code === "invalid_odds" && issue.field === "odds_ft_2")).toBe(true);
    expect(dataset.issues.some((issue) => issue.field === "odds_ft_x")).toBe(false);
  });

  it("does not store a cancelled 0-0 placeholder as a regulation result", () => {
    const [first] = loadMatches();
    expect(first).toBeDefined();
    const dataset = normalizeFootyStatsMatches(
      [
        {
          ...first,
          id: 91001,
          status: "canceled",
          homeGoalCount: 0,
          awayGoalCount: 0,
          homeGoals: [],
          awayGoals: [],
          team_a_shots: -1,
          team_b_shots: -1,
          team_a_shotsOnTarget: -1,
          team_b_shotsOnTarget: -1,
          team_a_xg: 0,
          team_b_xg: 0,
        },
      ],
      context,
    );
    const match = dataset.matches[0];
    expect(match?.status).toBe("CANCELLED");
    expect(match?.homeGoals).toBeNull();
    expect(match?.awayGoals).toBeNull();
    expect(match?.scoreSemantics).toBe("UNKNOWN");
    expect(match?.reportedHomeGoals).toBeNull();
    expect(match?.statistics).toEqual([]);
  });

  it("keeps a finished 0-0 and treats a missing shot sentinel as a null xG", () => {
    const [first] = loadMatches();
    expect(first).toBeDefined();
    const finished = normalizeFootyStatsMatches(
      [
        {
          ...first,
          id: 91002,
          status: "complete",
          homeGoalCount: 0,
          awayGoalCount: 0,
          homeGoals: [],
          awayGoals: [],
        },
      ],
      context,
    );
    expect(finished.matches[0]?.status).toBe("FINISHED");
    expect(finished.matches[0]?.homeGoals).toBe(0);
    expect(finished.matches[0]?.awayGoals).toBe(0);
    expect(finished.matches[0]?.scoreSemantics).toBe("REGULATION");

    const missingShots = normalizeFootyStatsMatches(
      [
        {
          ...first,
          id: 91003,
          status: "complete",
          homeGoalCount: 1,
          awayGoalCount: 0,
          team_a_shots: -1,
          team_b_shots: -1,
          team_a_xg: 0,
          team_b_xg: 0,
        },
      ],
      context,
    );
    const stats = missingShots.matches[0]?.statistics ?? [];
    expect(stats.length).toBeGreaterThan(0);
    expect(stats.every((stat) => stat.shots === null && stat.xG === null && stat.xGA === null)).toBe(true);
  });

  it("accepts only the provider placeholder signature for a stored 0-0 repair", () => {
    const placeholder = {
      status: "CANCELLED",
      homeGoals: 0,
      awayGoals: 0,
      providerStatus: "canceled",
      homeGoalCount: 0,
      awayGoalCount: 0,
      homeGoalMinutes: [],
      awayGoalMinutes: [],
      homeShots: -1,
      awayShots: "-1",
      explicitHomeFt: null,
      explicitAwayFt: null,
    };
    expect(isProviderPlaceholderScore(placeholder)).toBe(true);
    expect(isProviderPlaceholderScore({ ...placeholder, status: "FINISHED" })).toBe(false);
    expect(isProviderPlaceholderScore({ ...placeholder, homeGoals: 1 })).toBe(false);
    expect(isProviderPlaceholderScore({ ...placeholder, homeShots: 4 })).toBe(false);
    expect(isProviderPlaceholderScore({ ...placeholder, providerStatus: "complete" })).toBe(false);
    expect(
      isProviderPlaceholderScore({
        ...placeholder,
        status: "SCHEDULED",
        providerStatus: "incomplete",
      }),
    ).toBe(true);
  });

  it("rejects a match whose competition_id is not the requested season id", () => {
    const [first] = loadMatches();
    const dataset = normalizeFootyStatsMatches([{ ...first, competition_id: 999 }], context);
    expect(dataset.matches).toHaveLength(0);
    expect(dataset.issues.some((issue) => issue.code === "inconsistent_identifier")).toBe(true);
  });
});
