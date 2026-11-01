import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient } from "@football-analytics/database";
import { classifyMinute, interpretMatchScore } from "../src/ingestion/footystats/score-semantics.js";
import { parseCupImportConfig, parseCompetitionCatalog, historicalConfigForCups } from "../src/ingestion/historical/cup-config.js";
import { buildCupDiscoveryManifest } from "../src/ingestion/historical/cup-discovery.js";
import { configFingerprint } from "../src/ingestion/historical/config.js";
import { normalizeFootyStatsMatches } from "../src/ingestion/footystats/normalize.js";
import { persistNormalizedDataset } from "../src/ingestion/persist.js";

const prisma = createPrismaClient();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("cup competition discovery and scores", () => {
  it("parses the dry-run cup configuration", () => {
    const config = parseCupImportConfig(JSON.parse(readFileSync(path.join(root, "config/cup-import.json"), "utf8")));
    expect(config.dryRun).toBe(true);
    expect(config.endSeason).toBe("2026/2027");
    expect(config.selectedCompetitions).toContain("UEFA Conference League");
    expect(config.selectedCompetitions).not.toContain("FA Community Shield");
  });

  it("matches provider season ids without inventing a conference league season", () => {
    const catalog = parseCompetitionCatalog(JSON.parse(readFileSync(path.join(root, "config/competition-catalog.json"), "utf8")));
    const manifest = buildCupDiscoveryManifest({
      retrievedAt: "2026-11-01T00:00:00.000Z",
      catalog,
      startSeason: "2016/2017",
      endSeason: "2026/2027",
      selectedInternalNames: ["UEFA Champions League", "UEFA Conference League", "EFL Cup", "FA Cup"],
      leagues: [
        {
          name: "Champions League",
          league_name: "Champions League",
          country: "Europe",
          season: [{ id: 501, year: 20182019 }],
        },
        {
          name: "Champions League",
          league_name: "Champions League",
          country: "Asia",
          season: [{ id: 777, year: 20182019 }],
        },
        {
          name: "UEFA Europa Conference League",
          league_name: "UEFA Europa Conference League",
          country: "Europe",
          season: [
            { id: 900, year: 20182019 },
            { id: 901, year: 20212022 },
          ],
        },
        {
          name: "League Cup",
          league_name: "League Cup",
          country: "England",
          season: [{ id: 321, year: 20242025 }],
        },
      ],
    });
    const champions = manifest.competitions.find((competition) => competition.internalName === "UEFA Champions League");
    expect(champions?.availability).toBe("AMBIGUOUS");
    expect(champions?.selectedForImport).toBe(false);
    const conference = manifest.competitions.find((competition) => competition.internalName === "UEFA Conference League");
    expect(conference?.country).toBe("Europe");
    expect(conference?.entitlement).toBe("UNKNOWN");
    const early = conference?.seasons.find((season) => season.name === "2018/2019");
    expect(early?.providerSeasonId).toBe("900");
    expect(early?.availability).toBe("UNAVAILABLE");
    const first = conference?.seasons.find((season) => season.name === "2021/2022");
    expect(first?.providerSeasonId).toBe("901");
    expect(first?.availability).toBe("AVAILABLE");
    const missing = conference?.seasons.find((season) => season.name === "2016/2017");
    expect(missing?.providerSeasonId).toBeNull();
    const leagueCup = manifest.competitions.find((competition) => competition.internalName === "EFL Cup");
    expect(leagueCup?.providerLeagueName).toBe("League Cup");
    expect(leagueCup?.category).toBe("DOMESTIC_LEAGUE_CUP");
    const shield = manifest.notSelected.find((competition) => competition.internalName === "FA Community Shield");
    expect(shield?.selectedForImport).toBe(false);
  });

  it("keeps a cup import fingerprint distinct from a league import", () => {
    const cups = historicalConfigForCups(
      parseCupImportConfig(JSON.parse(readFileSync(path.join(root, "config/cup-import.json"), "utf8"))),
      [{ name: "Champions League", country: "Europe" }],
    );
    const leagues = historicalConfigForCups(
      parseCupImportConfig(JSON.parse(readFileSync(path.join(root, "config/cup-import.json"), "utf8"))),
      [{ name: "Premier League", country: "England" }],
    );
    expect(configFingerprint(cups)).not.toBe(configFingerprint(leagues));
    expect(cups.dryRun).toBe(true);
  });

  it("separates regulation, extra time, penalties, and unknown scores", () => {
    expect(classifyMinute("90+2")).toBe("regulation");
    expect(classifyMinute("105")).toBe("extra");
    expect(classifyMinute("pen")).toBe("penalty");
    const regulation = interpretMatchScore(
      { homeGoalCount: 2, awayGoalCount: 1, homeGoals: ["12", "90+2"], awayGoals: ["40"], extraTimeMinutes: 0 },
      "cup",
      "m1",
    );
    expect(regulation.scoreSemantics).toBe("REGULATION");
    expect(regulation.homeGoals).toBe(2);
    const extra = interpretMatchScore(
      { homeGoalCount: 2, awayGoalCount: 1, homeGoals: ["12", "105"], awayGoals: ["40"] },
      "cup",
      "m2",
    );
    expect(extra.scoreSemantics).toBe("AFTER_EXTRA_TIME");
    expect(extra.homeGoals).toBe(1);
    expect(extra.homeGoalsAfterExtraTime).toBe(2);
    expect(extra.extraTimeMinutes).toBeNull();
    const shootout = interpretMatchScore(
      { homeGoalCount: 1, awayGoalCount: 1, homeGoals: ["20"], awayGoals: ["80"], homePenalties: 4, awayPenalties: 3 },
      "cup",
      "m3",
    );
    expect(shootout.scoreSemantics).toBe("SHOOTOUT");
    expect(shootout.homeGoals).toBe(1);
    expect(shootout.penaltyHomeGoals).toBe(4);
    const unknown = interpretMatchScore({ homeGoalCount: 3, awayGoalCount: 2 }, "cup", "m4");
    expect(unknown.scoreSemantics).toBe("UNKNOWN");
    expect(unknown.homeGoals).toBeNull();
    expect(unknown.reportedHomeGoals).toBe(3);
    const neutral = interpretMatchScore({ homeGoalCount: 1, awayGoalCount: 0, no_home_away: true, extraTimeMinutes: 0 }, "cup", "m5");
    expect(neutral.noHomeAway).toBe(true);
    expect(neutral.neutralVenue).toBe(true);
    expect(neutral.homeGoals).toBe(1);
  });
});

describe("cup persistence", () => {
  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "TeamMappingReview",
        "HistoricalImportAttempt",
        "HistoricalImportCheckpoint",
        "OddsSnapshot",
        "MatchStatistics",
        "PlayerMatchStatistics",
        "TeamStatisticsSnapshot",
        "PlayerAvailability",
        "RawProviderRecord",
        "ProviderEntityMapping",
        "DataIngestionRun",
        "Match",
        "Player",
        "Team",
        "Season",
        "Competition",
        "DataSource"
      RESTART IDENTITY CASCADE
    `);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("stores a cup replay separately and does not merge a same-name provider id", async () => {
    const first = cupDataset("101", 149, "Arsenal");
    const replay = cupDataset("202", 149, "Arsenal", { homeGoalCount: 1, awayGoalCount: 1 });
    await persistNormalizedDataset(prisma, first);
    await persistNormalizedDataset(prisma, replay);
    expect(await prisma.match.count()).toBe(2);
    const youth = cupDataset("303", 999, "Arsenal");
    youth.matches[0]!.homeTeamExternalId = "999";
    youth.teams = youth.teams.map((team) => (team.externalId === "149" ? { ...team, externalId: "999" } : team));
    await persistNormalizedDataset(prisma, youth);
    expect(await prisma.team.count({ where: { name: "Arsenal" } })).toBe(2);
    const review = await prisma.teamMappingReview.findFirst({ where: { externalId: "999" } });
    expect(review?.status).toBe("PENDING");
    const renamed = cupDataset("404", 149, "Arsenal Women");
    await persistNormalizedDataset(prisma, renamed);
    const arsenal = await prisma.team.findFirstOrThrow({ where: { name: "Arsenal" } });
    expect(arsenal.name).toBe("Arsenal");
    const conflict = await prisma.teamMappingReview.findFirst({ where: { externalId: "149", observedName: "Arsenal Women" } });
    expect(conflict?.status).toBe("CONFLICT");
  });
});

function cupDataset(matchId: string, homeId: number, homeName: string, score: { homeGoalCount?: number; awayGoalCount?: number } = {}) {
  return normalizeFootyStatsMatches(
    [
      {
        id: Number(matchId),
        homeID: homeId,
        awayID: 108,
        home_name: homeName,
        away_name: "Everton",
        season: "2018/2019",
        status: "complete",
        date_unix: 1533135600,
        competition_id: 501,
        homeGoalCount: score.homeGoalCount ?? 1,
        awayGoalCount: score.awayGoalCount ?? 0,
        extraTimeMinutes: 0,
        game_week: 1,
      },
    ],
    {
      competition: {
        externalId: "Europe::Champions League",
        name: "Champions League",
        country: "Europe",
        type: "CUP",
        category: "EUROPEAN_CUP",
      },
      seasonExternalId: "501",
      seasonName: "2018/2019",
      fetchedAt: "2026-11-01T00:00:00.000Z",
      include: { matchStatistics: false, teamStatistics: false, odds: false },
    },
  );
}
