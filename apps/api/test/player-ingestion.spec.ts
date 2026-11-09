import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient } from "@football-analytics/database";
import { FootyStatsClient, ProviderRequestError } from "../src/ingestion/footystats/client.js";
import { commandArgs } from "../src/cli/historical-commands.js";
import { mapAvailabilityStatus } from "../src/ingestion/players/availability.js";
import { estimatePlayerRequests, RECOMMENDED_FIRST_IMPORT } from "../src/ingestion/players/budget.js";
import {
  parsePlayerIngestionConfig,
  parsePlayerSelectionArgs,
  playerSyncPermitted,
  readPlayerIngestionConfig,
  scopePlayerIngestionConfig,
} from "../src/ingestion/players/config.js";
import { runPlayerImport, type LeaguePlayerPage, type PlayerPageSource } from "../src/ingestion/players/import.js";
import { HISTORICAL_SEASON_END, HISTORICAL_SEASON_START, TARGET_LEAGUES } from "../src/ingestion/players/fields.js";
import { seasonNamesInRange } from "../src/ingestion/historical/config.js";
import { parseMatchLineup } from "../src/ingestion/players/lineups.js";
import { normalizeLeaguePlayer, normalizePlayerName } from "../src/ingestion/players/normalize.js";
import { buildPlayerPlan, readManifestFile, selectPlayerSeasons } from "../src/ingestion/players/plan.js";
import { classifyPlayerProvenance, playerSnapshotUsableBeforeCutoff } from "../src/ingestion/players/provenance.js";
import { assessPlayerQuality } from "../src/ingestion/players/quality.js";
import {
  classifyImportCheckpoints,
  classifyStoredField,
  completenessPercent,
  measureStatisticField,
  MEASURED_STATISTIC_FIELDS,
  summarizeMemberships,
  type StoredCheckpoint,
} from "../src/ingestion/players/diagnostics.js";
import { buildPlayerCoverage, buildPlayerHealth, renderPlayerCoverageMarkdown } from "../src/ingestion/players/report.js";
import { loadIdentityIndex, persistLeaguePlayerPage, persistParsedLineup } from "../src/ingestion/players/store.js";
import { readFile } from "node:fs/promises";
import path from "node:path";

const prisma = createPrismaClient();
const root = path.resolve(import.meta.dirname, "../../..");

beforeEach(async () => {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      "ProspectiveOutcome",
      "ProspectivePrediction",
      "DeployedModel",
      "HistoricalImportAttempt",
      "HistoricalImportCheckpoint",
      "PlayerIdentityReview",
      "PlayerDataObservation",
      "PlayerStatisticsSnapshot",
      "PlayerSeasonStatistics",
      "PlayerTeamMembership",
      "OddsSnapshot",
      "MatchStatistics",
      "PlayerMatchStatistics",
      "TeamStatisticsSnapshot",
      "PlayerAvailability",
      "RawProviderRecord",
      "ProviderEntityMapping",
      "DataIngestionRun",
      "TeamMappingReview",
      "MatchObservation",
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

describe("player ingestion foundations", () => {
  it("keeps the completed player import from calling extra provider endpoints", async () => {
    const config = await readPlayerIngestionConfig(path.join(root, "config/player-ingestion.json"));
    const currentSeason = JSON.parse(await readFile(path.join(root, "config/current-season.json"), "utf8")) as {
      playerIngestion?: { enabled?: boolean };
    };
    expect(config.enabled).toBe(true);
    expect(config.refreshCompleted).toBe(false);
    expect(config.includeIndividualPlayers).toBe(false);
    expect(config.includeMatchDetails).toBe(false);
    expect(config.historicalSnapshots).toBe(false);
    expect(config.maxPages).toBe(3);
    expect(config.maxRequests).toBe(3);
    expect(config.maxCompetitions).toBe(1);
    expect(config.maxSeasons).toBe(1);
    expect(config.competitions).toHaveLength(5);
    expect(config.seasons).toHaveLength(11);
    expect(currentSeason.playerIngestion?.enabled).toBe(false);
    expect(commandArgs(["--", "--execute", "--league", "Premier League"])).toEqual(["--execute", "--league", "Premier League"]);
    expect(playerSyncPermitted({ currentSeasonEnabled: false, playerConfigEnabled: false, execute: true, fromDaily: true })).toBe(false);
    expect(
      playerSyncPermitted({ currentSeasonEnabled: true, playerConfigEnabled: true, execute: false, fromDaily: true }),
    ).toBe(false);
    expect(playerSyncPermitted({ currentSeasonEnabled: false, playerConfigEnabled: true, execute: true, fromDaily: true })).toBe(false);
  });

  it("authorizes one league-season from the five-league catalog and keeps the other 54 unselected", async () => {
    const config = await readPlayerIngestionConfig(path.join(root, "config/player-ingestion.json"));
    const currentSeason = JSON.parse(await readFile(path.join(root, "config/current-season.json"), "utf8")) as {
      season: string;
      leagues: Array<{ name: string; country: string }>;
      playerIngestion?: { enabled?: boolean };
    };
    const leagueManifest = await readManifestFile(path.join(root, "data/footystats/season-discovery.json"));
    const currentManifest = await readManifestFile(path.join(root, "data/footystats/current-season-discovery.json"));
    const configuredSeasons = [...seasonNamesInRange(HISTORICAL_SEASON_START, HISTORICAL_SEASON_END), "2026/2027"];
    expect(leagueManifest).not.toBeNull();
    expect(currentManifest).not.toBeNull();
    expect(config.competitions).toEqual(TARGET_LEAGUES.map((league) => ({ name: league.name, country: league.country })));
    expect(config.seasons).toEqual(configuredSeasons);
    expect(config.competitions).toHaveLength(5);
    expect(config.seasons).toHaveLength(11);
    expect(new Set(config.seasons).size).toBe(11);
    expect(selectPlayerSeasons(config.seasons, config.maxSeasons, config.currentSeason)).toEqual(["2026/2027"]);

    const plan = buildPlayerPlan({ config, leagueManifest, currentManifest });
    expect(plan.providerRequests).toBe(0);
    expect(plan.dryRun).toBe(true);
    expect(plan.catalogCombinations).toBe(55);
    expect(plan.selected).toHaveLength(1);
    expect(plan.notSelected).toHaveLength(54);
    expect(plan.selected[0]).toMatchObject({ competitionName: "Premier League", seasonName: "2026/2027", currentSeason: true });
    expect(plan.notSelected.some((row) => row.competitionName === "Premier League" && row.seasonName === "2016/2017")).toBe(true);
    expect(plan.budget.oneLeagueSeason).toMatchObject({ minimum: 1, maximum: config.maxPages });
    expect(plan.budget.fiveCurrentLeagues).toMatchObject({ minimum: 5, maximum: 5 * config.maxPages });
    expect(plan.budget.historicalFiveLeagues).toMatchObject({ minimum: 50, maximum: 50 * config.maxPages });
    expect(plan.budget.historicalSnapshotRequests.maximum).toBe(0);
    expect(plan.budget.individualPlayerRequests.maximum).toBe(0);
    expect(plan.budget.matchDetailRequests.maximum).toBe(0);
    expect(plan.limitations.join(" ")).toContain("PARTIAL");

    const laLiga = buildPlayerPlan({
      config: scopePlayerIngestionConfig(config, { leagues: ["La Liga"], seasons: ["2026/2027"] }),
      leagueManifest,
      currentManifest,
    });
    expect(laLiga.selected).toHaveLength(1);
    expect(laLiga.catalogCombinations).toBe(1);
    expect(laLiga.selected[0]).toMatchObject({ competitionName: "La Liga", country: "Spain", seasonName: "2026/2027", currentSeason: true });
    expect(laLiga.selected[0]?.providerSeasonId).toMatch(/^\d+$/);

    const bundesliga = buildPlayerPlan({
      config: scopePlayerIngestionConfig(config, { leagues: ["Bundesliga"], seasons: ["2022/2023"] }),
      leagueManifest,
      currentManifest,
    });
    expect(bundesliga.selected).toHaveLength(1);
    expect(bundesliga.selected[0]).toMatchObject({
      competitionName: "Bundesliga",
      country: "Germany",
      seasonName: "2022/2023",
      currentSeason: false,
    });
    expect(bundesliga.selected[0]?.providerSeasonId).toMatch(/^\d+$/);

    const raw = JSON.parse(await readFile(path.join(root, "config/player-ingestion.json"), "utf8")) as Record<string, unknown>;
    const authorized = parsePlayerIngestionConfig({ ...raw, maxCompetitions: 5, maxSeasons: 11 });
    const full = buildPlayerPlan({ config: authorized, leagueManifest, currentManifest });
    expect(full.selected).toHaveLength(55);
    expect(full.missingProviderSeasonIds).toEqual([]);
    expect(new Set(full.selected.map((row) => `${row.country}::${row.competitionName}::${row.seasonName}`)).size).toBe(55);
    for (const row of full.selected) {
      const source = row.currentSeason ? currentManifest : leagueManifest;
      const competition = source?.find((item) => item.name === row.competitionName && item.country === row.country);
      const season = competition?.seasons.find((item) => item.name === row.seasonName);
      expect(row.providerSeasonId).toBe(season?.providerSeasonId);
      expect(season?.providerSeasonId).toMatch(/^\d+$/);
    }
    const multiple = scopePlayerIngestionConfig(parsePlayerIngestionConfig({ ...raw, maxCompetitions: 2, maxSeasons: 2 }), {
      leagues: ["La Liga", "Serie A"],
      seasons: ["2022/2023", "2023/2024"],
    });
    expect(multiple.competitions.map((competition) => competition.name)).toEqual(["La Liga", "Serie A"]);
    expect(multiple.seasons).toEqual(["2022/2023", "2023/2024"]);
    expect(buildPlayerPlan({ config: multiple, leagueManifest, currentManifest }).selected).toHaveLength(4);

    expect(() => scopePlayerIngestionConfig(config, { leagues: ["La Liga"] })).toThrow(/maxSeasons/);
    expect(() => scopePlayerIngestionConfig(config, { seasons: ["2026/2027"] })).toThrow(/maxCompetitions/);
    expect(() => scopePlayerIngestionConfig(config, { leagues: TARGET_LEAGUES.map((league) => league.name), seasons: config.seasons })).toThrow(/maxCompetitions/);
    expect(() => scopePlayerIngestionConfig(config, { leagues: ["FA Cup"], seasons: ["2026/2027"] })).toThrow(/not in the player ingestion config/);
    expect(() => parsePlayerIngestionConfig({ provider: "footystats", competitions: [{ name: "FA Cup", country: "England" }], seasons: ["2026/2027"] })).toThrow(/FA Cup/);
    expect(() =>
      parsePlayerIngestionConfig({
        provider: "footystats",
        competitions: [{ name: "Premier League", country: "England" }],
        seasons: ["2026/2027", "2026/2027"],
      }),
    ).toThrow(/Duplicate seasons/);
    expect(parsePlayerSelectionArgs(["--", "--league", "La Liga", "--season", "2026/2027"])).toMatchObject({
      execute: false,
      leagues: ["La Liga"],
      seasons: ["2026/2027"],
    });
    expect(parsePlayerSelectionArgs(["--league", "Bundesliga", "--league", "Ligue 1", "--season", "2022/2023", "--execute"])).toMatchObject({
      execute: true,
      leagues: ["Bundesliga", "Ligue 1"],
      seasons: ["2022/2023"],
    });

    const daily = buildPlayerPlan({
      config: parsePlayerIngestionConfig({
        ...raw,
        seasons: [currentSeason.season],
        competitions: currentSeason.leagues.slice(0, config.maxCompetitions),
      }),
      leagueManifest,
      currentManifest,
    });
    expect(currentSeason.playerIngestion?.enabled).toBe(false);
    expect(daily.selected).toHaveLength(1);
    expect(daily.selected[0]).toMatchObject({ competitionName: "Premier League", seasonName: "2026/2027" });
    const dry = await runPlayerImport(prisma, {
      config,
      planRows: [planRow("season-id")],
      execute: false,
      source: {
        async fetchLeaguePlayers() {
          throw new Error("The dry run tried to call the provider.");
        },
      },
    });
    expect(dry.executed).toBe(false);
    expect(dry.providerRequests).toBe(0);
    expect(dry.results[0]?.status).toBe("SKIPPED");
  });

  it("does not call the provider on a dry run or when ingestion is disabled", async () => {
    const seeded = await seedLeague();
    const calls: number[] = [];
    const source = trackingSource(calls, [page([player(1, "Bukayo Saka")])]);
    const disabled = await runPlayerImport(prisma, {
      config: ingestionConfig({ enabled: false }),
      planRows: [planRow(seeded.season.id)],
      execute: true,
      source,
    });
    expect(disabled.providerRequests).toBe(0);
    expect(calls).toEqual([]);
    const dry = await runPlayerImport(prisma, {
      config: ingestionConfig({ enabled: true }),
      planRows: [planRow(seeded.season.id)],
      execute: false,
      source,
    });
    expect(dry.providerRequests).toBe(0);
    expect(calls).toEqual([]);
    expect(await prisma.player.count()).toBe(0);
  });

  it("maps provider ids, duplicate names, loans, and unknown clubs without merging people", async () => {
    const seeded = await seedLeague();
    const observedAt = new Date("2026-11-09T12:00:00.000Z");
    const index = await loadIdentityIndex(prisma, seeded.source.id);
    const records = [
      player(1, "José Alvarez", { club_team_id: 10, club_team_2_id: 11, position: "Midfielder" }),
      player(2, "Jose Alvarez", { club_team_id: 404, club_team_2_id: -1, goals_overall: undefined }),
      player(1, "José Alvarez"),
    ];
    const saved = await persistLeaguePlayerPage(prisma, context(seeded, observedAt), records, index);
    expect(saved.playersCreated).toBe(2);
    expect(saved.duplicateNameCandidates).toBe(1);
    expect(normalizePlayerName("José Alvarez")).toBe(normalizePlayerName("Jose Alvarez"));
    const players = await prisma.player.findMany({ orderBy: { name: "asc" } });
    expect(players).toHaveLength(2);
    const second = players.find((item) => item.name === "Jose Alvarez");
    expect(second?.position).toBe("Forward");
    const stats = await prisma.playerSeasonStatistics.findFirst({ where: { player: { name: "Jose Alvarez" } } });
    expect(stats?.goals).toBeNull();
    const memberships = await prisma.playerTeamMembership.findMany({ where: { player: { name: "José Alvarez" } } });
    expect(memberships.map((item) => item.membershipKind).sort()).toEqual(["LOAN", "UNKNOWN"]);
    expect(memberships.every((item) => item.boundariesKnown === false && item.validFrom === null)).toBe(true);
    const unresolved = await prisma.playerTeamMembership.findFirst({ where: { externalTeamId: "404" } });
    expect(unresolved?.resolutionStatus).toBe("UNRESOLVED");
    expect(unresolved?.teamId).toBeNull();
    expect(await prisma.team.count({ where: { name: { contains: "404" } } })).toBe(0);
    const review = await prisma.playerIdentityReview.findFirst({ where: { status: "AMBIGUOUS" } });
    expect(review?.reason).toContain("duplicate_name_candidate");
    expect(await prisma.player.count()).toBe(2);
  });

  it("preserves raw payloads, first-observed time, and players that later disappear", async () => {
    const seeded = await seedLeague();
    const observedAt = new Date("2026-11-09T12:00:00.000Z");
    const first = [player(7, "Keeper", { minutes_played_overall: -5, goals_overall: 1 })];
    const index = await loadIdentityIndex(prisma, seeded.source.id);
    await persistLeaguePlayerPage(prisma, context(seeded, observedAt), first, index);
    const later = new Date("2026-11-10T12:00:00.000Z");
    await persistLeaguePlayerPage(prisma, context(seeded, later), [player(8, "Other")], index);
    const kept = await prisma.player.findFirst({ where: { name: "Keeper" } });
    expect(kept).not.toBeNull();
    const observation = await prisma.playerDataObservation.findFirst({ where: { externalPlayerId: "7" } });
    expect(observation?.firstObservedAt.toISOString()).toBe(observedAt.toISOString());
    expect(await prisma.playerDataObservation.count({ where: { externalPlayerId: "7" } })).toBe(1);
    const stats = await prisma.playerSeasonStatistics.findFirst({ where: { playerId: kept?.id } });
    expect(stats?.minutesPlayed).toBeNull();
    expect(stats?.goals).toBe(1);
    const raw = await prisma.rawProviderRecord.findFirst({ where: { category: "PLAYER", externalId: { contains: ":7" } } });
    expect(JSON.stringify(raw?.payload)).toContain("-5");
    expect(JSON.stringify(raw?.payload)).not.toContain("FOOTYSTATS_API_KEY");
  });

  it("stores lineups without treating a missing minute as zero or a historical XI as a prediction", async () => {
    const seeded = await seedLeague();
    const match = await prisma.match.create({
      data: {
        seasonId: seeded.season.id,
        homeTeamId: seeded.home.id,
        awayTeamId: seeded.away.id,
        kickoffTime: new Date("2026-11-07T15:00:00.000Z"),
        kickoffPrecision: "INSTANT",
        status: "FINISHED",
        homeGoals: 1,
        awayGoals: 0,
        scoreSemantics: "REGULATION",
      },
    });
    await prisma.providerEntityMapping.create({
      data: { dataSourceId: seeded.source.id, entityType: "MATCH", externalId: "500", matchId: match.id },
    });
    const payload = {
      status: "complete",
      lineups: { team_a: [{ player_id: 21, full_name: "Starter", position: "D" }] },
      bench: { team_a: [{ player_id: 22, full_name: "Bench" }, { player_id: 23, full_name: "Sub", sub_in_minute: 70 }] },
    };
    const parsed = parseMatchLineup(payload, { homeTeamId: "10", awayTeamId: "11" });
    expect(parsed.classification).toBe("HISTORICAL_LINEUP");
    expect(parsed.appearances.find((item) => item.externalPlayerId === "22")?.minutesPlayed).toBeNull();
    const index = await loadIdentityIndex(prisma, seeded.source.id);
    const observedAt = new Date("2026-11-09T18:00:00.000Z");
    const first = await persistParsedLineup(
      prisma,
      { dataSourceId: seeded.source.id, matchExternalId: "500", lineup: parsed, observedAt, rawPayload: payload },
      index,
    );
    expect(first.inserted).toBe(3);
    const bench = await prisma.playerMatchStatistics.findFirst({ where: { player: { name: "Bench" } } });
    expect(bench?.minutesPlayed).toBeNull();
    expect(bench?.lineupRole).toBe("BENCH");
    expect(bench?.goals).toBeNull();
    const sub = await prisma.playerMatchStatistics.findFirst({ where: { player: { name: "Sub" } } });
    expect(sub?.substitutedInMinute).toBe(70);
    const again = await persistParsedLineup(
      prisma,
      { dataSourceId: seeded.source.id, matchExternalId: "500", lineup: parsed, observedAt: new Date("2026-11-10T00:00:00.000Z"), rawPayload: payload },
      index,
    );
    expect(again.inserted).toBe(0);
    const reread = await prisma.playerMatchStatistics.findFirst({ where: { player: { name: "Starter" } } });
    expect(reread?.lineupFirstObservedAt?.toISOString()).toBe(observedAt.toISOString());
    const predicted = parseMatchLineup({ predicted_lineup: true, lineups: { team_a: [{ player_id: 1, full_name: "Guess" }] } });
    expect(predicted.classification).toBe("PREDICTED_LINEUP");
    const confirmed = parseMatchLineup(
      { status: "incomplete", lineups: { team_a: [{ player_id: 1, full_name: "Named" }] } },
      { publishedAt: "2026-11-07T10:00:00.000Z", kickoff: "2026-11-07T15:00:00.000Z", homeTeamId: "10" },
    );
    expect(confirmed.classification).toBe("CONFIRMED_LINEUP");
    expect(parseMatchLineup({ lineups: { unexpected: true } }).issues).toContain("unrecognized_lineups_shape");
  });

  it("pages, stops on a short cap, resumes, and does not complete a failed season", async () => {
    const seeded = await seedLeague();
    const calls: number[] = [];
    const source = trackingSource(calls, [
      page([player(1, "One")], 2),
      page([player(2, "Two")], 2),
    ]);
    const capped = await runPlayerImport(prisma, {
      config: ingestionConfig({ enabled: true, maxPages: 1, maxRequests: 5, refreshCompleted: true }),
      planRows: [planRow(seeded.season.id)],
      execute: true,
      source,
      now: new Date("2026-11-09T12:00:00.000Z"),
    });
    expect(capped.providerRequests).toBe(1);
    expect(capped.results[0]?.status).toBe("PARTIAL");
    expect(calls).toEqual([1]);
    expect(await prisma.player.count()).toBe(1);

    await prisma.historicalImportCheckpoint.deleteMany();
    await prisma.historicalImportAttempt.deleteMany();
    calls.length = 0;
    const failing = failingSource(new ProviderRequestError("FootyStats temporary failure (429): slow down", 429, 1));
    const limited = await runPlayerImport(prisma, {
      config: ingestionConfig({ enabled: true, maxPages: 2, refreshCompleted: true }),
      planRows: [planRow(seeded.season.id)],
      execute: true,
      source: failing,
    });
    expect(limited.results[0]?.status).toBe("FAILED");
    expect(limited.providerRequests).toBe(0);
    const checkpoint = await prisma.historicalImportCheckpoint.findFirst({ where: { category: "PLAYER_STATISTICS" } });
    expect(checkpoint?.status).not.toBe("COMPLETED");

    await prisma.historicalImportCheckpoint.deleteMany();
    await prisma.historicalImportAttempt.deleteMany();
    let attempt = 0;
    const flaky: PlayerPageSource = {
      async fetchLeaguePlayers(input) {
        attempt += 1;
        if (attempt === 2) {
          throw new Error("page failed");
        }
        const body = input.page === 1 ? page([player(3, "Three")], 2) : page([player(4, "Four")], 2);
        return { ...body, fetchedAt: "2026-11-09T12:00:00.000Z" };
      },
    };
    const partial = await runPlayerImport(prisma, {
      config: ingestionConfig({ enabled: true, maxPages: 2, refreshCompleted: false }),
      planRows: [planRow(seeded.season.id)],
      execute: true,
      source: flaky,
    });
    expect(partial.results[0]?.status).toBe("PARTIAL");
    const resumed = await runPlayerImport(prisma, {
      config: ingestionConfig({ enabled: true, maxPages: 2, refreshCompleted: false }),
      planRows: [planRow(seeded.season.id)],
      execute: true,
      source: flaky,
    });
    expect(resumed.results[0]?.status).toBe("COMPLETED");
    expect(await prisma.player.count({ where: { name: { in: ["Three", "Four"] } } })).toBe(2);
    const invalid = await runPlayerImport(prisma, {
      config: ingestionConfig({ enabled: true, maxPages: 1, refreshCompleted: true, competitions: [{ name: "La Liga", country: "Spain" }] }),
      planRows: [{ ...planRow(seeded.season.id), competitionName: "La Liga", country: "Spain", competitionExternalId: "Spain::La Liga", providerSeasonId: "999" }],
      execute: true,
      source: {
        async fetchLeaguePlayers() {
          throw new Error("FootyStats response was not valid JSON");
        },
      },
    });
    expect(invalid.results[0]?.status).toBe("FAILED");
    expect(invalid.results[0]?.reason).toContain("not valid JSON");
  });

  it("keeps a completed league-season import when the catalog fingerprint changes", async () => {
    const seeded = await seedLeague();
    const observedAt = new Date("2026-11-09T12:00:00.000Z");
    const calls: number[] = [];
    const first = await runPlayerImport(prisma, {
      config: ingestionConfig({
        enabled: true,
        maxPages: 1,
        maxRequests: 3,
        refreshCompleted: false,
        competitions: [{ name: "Premier League", country: "England" }],
        seasons: ["2026/2027"],
      }),
      planRows: [planRow(seeded.season.id)],
      execute: true,
      source: trackingSource(calls, [page([player(1, "Bukayo Saka")], 1)]),
      now: observedAt,
    });
    expect(first.results[0]?.status).toBe("COMPLETED");
    expect(calls).toEqual([1]);
    const before = {
      players: await prisma.player.count(),
      statistics: await prisma.playerSeasonStatistics.count(),
      observations: await prisma.playerDataObservation.count(),
      snapshots: await prisma.playerStatisticsSnapshot.count(),
    };
    const observation = await prisma.playerDataObservation.findFirstOrThrow({ where: { externalPlayerId: "1" } });
    calls.length = 0;
    const again = await runPlayerImport(prisma, {
      config: ingestionConfig({
        enabled: true,
        maxPages: 3,
        maxRequests: 3,
        refreshCompleted: false,
        competitions: TARGET_LEAGUES.map((league) => ({ name: league.name, country: league.country })),
        seasons: [...seasonNamesInRange(HISTORICAL_SEASON_START, HISTORICAL_SEASON_END), "2026/2027"],
      }),
      planRows: [planRow(seeded.season.id)],
      execute: true,
      source: {
        async fetchLeaguePlayers() {
          calls.push(99);
          throw new Error("completed pages must not be requested");
        },
      },
      now: new Date("2026-11-10T12:00:00.000Z"),
    });
    expect(again.providerRequests).toBe(0);
    expect(again.results[0]?.status).toBe("SKIPPED");
    expect(again.results[0]?.pagesCompleted).toBe(1);
    expect(again.results[0]?.pagesExpected).toBe(1);
    expect(calls).toEqual([]);
    expect(await prisma.player.count()).toBe(before.players);
    expect(await prisma.playerSeasonStatistics.count()).toBe(before.statistics);
    expect(await prisma.playerDataObservation.count()).toBe(before.observations);
    expect(await prisma.playerStatisticsSnapshot.count()).toBe(before.snapshots);
    const reread = await prisma.playerDataObservation.findFirstOrThrow({ where: { externalPlayerId: "1" } });
    expect(reread.firstObservedAt.toISOString()).toBe(observation.firstObservedAt.toISOString());
    expect(reread.firstObservedAt.toISOString()).toBe(observedAt.toISOString());
    expect(await prisma.historicalImportCheckpoint.count({ where: { category: "PLAYER_STATISTICS" } })).toBe(1);
    expect(await prisma.historicalImportCheckpoint.count({ where: { category: "PLAYER_STATISTICS", status: "COMPLETED" } })).toBe(1);
  });

  it("stops at maxRequests and leaves the unfinished season partial", async () => {
    const seeded = await seedLeague();
    const calls: number[] = [];
    const result = await runPlayerImport(prisma, {
      config: ingestionConfig({ enabled: true, maxPages: 2, maxRequests: 1, refreshCompleted: false }),
      planRows: [
        planRow(seeded.season.id),
        { ...planRow(seeded.season.id), seasonName: "2022/2023", currentSeason: false, providerSeasonId: "2012" },
      ],
      execute: true,
      source: trackingSource(calls, [page([player(1, "One")], 2)]),
      now: new Date("2026-11-09T12:00:00.000Z"),
    });
    expect(result.providerRequests).toBe(1);
    expect(result.results[0]?.status).toBe("PARTIAL");
    expect(result.results[1]?.status).toBe("BLOCKED");
    expect(result.results[1]?.reason).toContain("maxRequests");
    expect(calls).toEqual([1]);
    const checkpoint = await prisma.historicalImportCheckpoint.findFirst({ where: { seasonExternalId: "1625", category: "PLAYER_STATISTICS" } });
    expect(checkpoint?.status).toBe("PARTIAL");
    expect(await prisma.historicalImportCheckpoint.count({ where: { seasonExternalId: "2012" } })).toBe(0);
  });

  it("refuses reconstructed and unpublished snapshots as pre-match features", () => {
    const cutoff = new Date("2020-10-01T00:00:00.000Z");
    expect(
      classifyPlayerProvenance({ maxTime: new Date("2020-09-01T00:00:00.000Z"), currentSeason: false, publishedAt: null }),
    ).toBe("RECONSTRUCTED_HISTORICAL_SNAPSHOT");
    expect(
      playerSnapshotUsableBeforeCutoff({
        provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
        asOf: new Date("2020-09-01T00:00:00.000Z"),
        publishedAt: null,
        firstObservedAt: new Date("2026-11-09T00:00:00.000Z"),
        cutoff,
      }).usable,
    ).toBe(false);
    expect(
      playerSnapshotUsableBeforeCutoff({
        provenance: "UNKNOWN_PROVENANCE",
        asOf: null,
        publishedAt: null,
        firstObservedAt: new Date("2019-01-01T00:00:00.000Z"),
        cutoff,
      }).usable,
    ).toBe(false);
    expect(
      playerSnapshotUsableBeforeCutoff({
        provenance: "CURRENT_OBSERVATION",
        asOf: null,
        publishedAt: null,
        firstObservedAt: new Date("2020-09-01T00:00:00.000Z"),
        cutoff,
      }).reason,
    ).toBe("current_observation_has_no_publication_time");
    const normalized = normalizeLeaguePlayer({ id: 9, full_name: "No Stats" });
    expect(normalized?.statistics.goals).toBeNull();
    expect(normalized?.statistics.expectedGoals).toBeNull();
    expect(normalized?.statistics.goalsPrevented).toBeNull();
    expect(mapAvailabilityStatus(undefined).status).toBe("UNKNOWN");
    expect(mapAvailabilityStatus("mystery").status).toBe("UNKNOWN");
    expect(mapAvailabilityStatus("out injured").status).toBe("INJURED");
  });

  it("estimates requests without inventing player totals and reports empty coverage", async () => {
    const budget = estimatePlayerRequests({
      selectedSeasons: 1,
      currentSeasons: 5,
      historicalSeasons: 50,
      includeIndividualPlayers: false,
      includeMatchDetails: false,
      historicalSnapshots: false,
      snapshotsPerSeason: 1,
      maxPages: 1,
      knownPlayerCount: null,
      knownMatchCount: null,
    });
    expect(budget.oneLeagueSeason.minimum).toBe(1);
    expect(budget.oneLeagueSeason.maximum).toBe(1);
    expect(budget.fiveCurrentLeagues.minimum).toBe(5);
    expect(budget.historicalFiveLeagues.minimum).toBe(50);
    expect(budget.individualPlayerRequests.maximum).toBe(0);
    expect(budget.matchDetailRequests.maximum).toBe(0);
    expect(RECOMMENDED_FIRST_IMPORT.maxRequests).toBe(1);
    const plan = buildPlayerPlan({
      config: ingestionConfig({ enabled: false, competitions: [], seasons: [] }),
      leagueManifest: [
        {
          name: "Premier League",
          country: "England",
          competitionExternalId: "England::Premier League",
          seasons: [{ name: "2018/2019", providerSeasonId: "1625" }],
        },
      ],
      currentManifest: null,
    });
    expect(plan.providerRequests).toBe(0);
    expect(plan.dryRun).toBe(true);
    const report = await buildPlayerCoverage({
      prisma,
      leagueManifest: null,
      currentManifest: null,
      currentSeason: "2026/2027",
      generatedAt: "2026-11-09T12:00:00.000Z",
    });
    expect(report.imported).toBe(false);
    expect(report.providerRequests).toBe(0);
    expect(JSON.stringify(report)).not.toMatch(/"coveragePercent"/);
    expect(renderPlayerCoverageMarkdown(report)).toContain("NOT_CHECKED");
    const quality = assessPlayerQuality({
      players: [
        {
          externalPlayerId: "9",
          seasonExternalId: "1625",
          teamKey: "10",
          position: null,
          appearances: null,
          minutesPlayed: 6000,
          goals: null,
          duplicateIdentity: true,
          duplicateSeasonRecord: false,
          teamResolution: "UNRESOLVED",
          membershipAmbiguous: true,
          inconsistentTeam: false,
          suspiciousTransferAfterCutoff: true,
          issues: ["negative_value:goals_overall", "invalid_number:minutes_played_overall"],
        },
      ],
      snapshots: [
        {
          externalPlayerId: "9",
          seasonExternalId: "",
          provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
          firstObservedAt: "2026-11-09T00:00:00.000Z",
          requestedCutoff: "2020-10-01T00:00:00.000Z",
          lastMatchAt: "2021-05-01T00:00:00.000Z",
          duplicateObservation: true,
          paginationIncomplete: true,
          providerSeasonMissing: true,
          schemaIssue: "unexpected_field",
        },
      ],
      tested: { pagination: true, schema: true, leakage: true },
    });
    expect(quality.find((item) => item.id === "duplicate_player_ids")?.status).toBe("FAIL");
    expect(quality.find((item) => item.id === "future_data_leakage")?.status).toBe("FAIL");
    expect(quality.find((item) => item.id === "missing_position")?.status).toBe("WARNING");
    expect(quality.find((item) => item.id === "negative_goals")?.examples).toContain("9");
  });

  it("does not rewrite a prospective probability while importing players", async () => {
    const seeded = await seedLeague();
    const model = await prisma.deployedModel.create({
      data: {
        name: "xgboost_c",
        version: "1.0.0",
        artifactFingerprint: "fingerprint",
        featureSchemaVersion: "1.0.0",
        datasetVariant: "C",
        trainingPeriod: ["2016/2017"],
        hyperparameters: {},
        artifactRelativePath: "services/ml/artifacts/prospective/xgboost_c/1.0.0",
        sourceArtifactFingerprint: "source",
        frozenAt: new Date("2026-11-01T00:00:00.000Z"),
      },
    });
    const kickoff = new Date("2026-11-07T15:00:00.000Z");
    const match = await prisma.match.create({
      data: {
        seasonId: seeded.season.id,
        homeTeamId: seeded.home.id,
        awayTeamId: seeded.away.id,
        kickoffTime: kickoff,
        kickoffPrecision: "INSTANT",
        status: "FINISHED",
        homeGoals: 2,
        awayGoals: 1,
        scoreSemantics: "REGULATION",
      },
    });
    const prediction = await prisma.prospectivePrediction.create({
      data: {
        matchId: match.id,
        deployedModelId: model.id,
        policyName: "manual-daily-v1",
        createdAt: new Date(kickoff.getTime() - 20 * 60 * 60 * 1000),
        leadTimeHours: 20,
        actualLeadHours: 20,
        scheduledKickoffTime: kickoff,
        predictionCutoff: new Date(kickoff.getTime() - 20 * 60 * 60 * 1000),
        featureSchemaVersion: "1.0.0",
        featureSnapshotFingerprint: "feature",
        featureSnapshot: { unchanged: true },
        provenance: { prediction_role: "PRIMARY" },
        freshnessStatus: "FRESH",
        freshnessDetail: {},
        timing: "ON_TIME",
        homeWinProbability: "0.51000000",
        drawProbability: "0.25000000",
        awayWinProbability: "0.24000000",
        warnings: [],
      },
    });
    await runPlayerImport(prisma, {
      config: ingestionConfig({ enabled: true, maxPages: 1, refreshCompleted: true }),
      planRows: [planRow(seeded.season.id)],
      execute: true,
      source: trackingSource([], [page([player(1, "Imported")])]),
      now: new Date("2026-11-09T12:00:00.000Z"),
    });
    const after = await prisma.prospectivePrediction.findUniqueOrThrow({ where: { id: prediction.id } });
    expect(Number(after.homeWinProbability)).toBe(0.51);
    expect(Number(after.drawProbability)).toBe(0.25);
    expect(Number(after.awayWinProbability)).toBe(0.24);
    expect(after.createdAt.toISOString()).toBe(prediction.createdAt.toISOString());
    expect(after.featureSnapshot).toEqual({ unchanged: true });
  });

  it("reports field completeness, unique clubs, and effective checkpoints without treating zero as missing", async () => {
    const goalsDefinition = MEASURED_STATISTIC_FIELDS.find((item) => item.id === "goals");
    expect(goalsDefinition).toBeDefined();
    const allZero = measureStatisticField(goalsDefinition!, {
      total: 3,
      nonNull: 3,
      zeroCount: 3,
      minimum: 0,
      maximum: 0,
      sum: 0,
      payloads: 3,
      payloadsWithKey: 3,
      includeStatsRequested: 3,
    });
    expect(allZero.nullCount).toBe(0);
    expect(allZero.zeroCount).toBe(3);
    expect(allZero.completenessPercent).toBe(100);
    expect(allZero.zeroTreatedAsMissing).toBe(false);
    expect(allZero.availability).toBe("STORED");
    expect(completenessPercent(2, 3)).toBe(66.67);
    expect(
      classifyStoredField({
        group: "INCLUDE_STATS",
        totalRecords: 3,
        nonNullCount: 0,
        payloads: 3,
        payloadsWithKey: 0,
        includeStatsRequested: 3,
      }),
    ).toEqual({ availability: "UNAVAILABLE", verification: "EMPIRICALLY_ABSENT" });
    expect(
      classifyStoredField({
        group: "INCLUDE_STATS",
        totalRecords: 3,
        nonNullCount: 0,
        payloads: 3,
        payloadsWithKey: 0,
        includeStatsRequested: 0,
      }).availability,
    ).toBe("UNVERIFIED");
    expect(
      classifyStoredField({
        group: "UNVERIFIED",
        totalRecords: 3,
        nonNullCount: 0,
        payloads: 3,
        payloadsWithKey: 0,
        includeStatsRequested: 3,
      }),
    ).toEqual({ availability: "UNVERIFIED", verification: "NOT_MAPPED" });

    const clubs = summarizeMemberships({
      storedPlayers: 533,
      playersWithMembershipRecords: 533,
      membershipRecords: 542,
      uniqueMappedClubs: 20,
      mappedMembershipRecords: 542,
      uniqueMappedExternalClubs: 20,
      playersWithMultipleClubMemberships: 9,
      unresolvedMemberships: 0,
      ambiguousMemberships: 0,
      playersWithNoMappedClub: 0,
      membershipKinds: [
        { membershipKind: "LOAN", resolutionStatus: "MAPPED", count: 9 },
        { membershipKind: "UNKNOWN", resolutionStatus: "MAPPED", count: 533 },
      ],
    });
    expect(clubs.clubsWithMappedMemberships).toBe(20);
    expect(clubs.mappedMembershipRecords).toBe(542);
    expect(clubs.extraMembershipRows).toBe(9);
    expect(clubs.explanation).toContain("distinct team ids");

    const classified = classifyImportCheckpoints([
      storedCheckpoint({
        id: "partial",
        status: "PARTIAL",
        pagesCompleted: 1,
        pagesExpected: null,
        fingerprint: "page-cap",
        createdAt: "2026-11-09T13:25:32.000Z",
        completedAt: "2026-11-09T13:25:34.000Z",
        updatedAt: "2026-11-09T13:33:03.000Z",
      }),
      storedCheckpoint({
        id: "completed",
        status: "COMPLETED",
        pagesCompleted: 3,
        pagesExpected: 3,
        fingerprint: "full-pages",
        createdAt: "2026-11-09T13:33:35.000Z",
        completedAt: "2026-11-09T13:33:54.000Z",
        updatedAt: "2026-11-09T13:33:54.000Z",
      }),
    ]);
    expect(classified.duplicateActiveCheckpoints).toBe(false);
    expect(classified.effective.map((item) => item.id)).toEqual(["completed"]);
    expect(classified.effective[0]?.paginationComplete).toBe(true);
    expect(classified.effective[0]?.interpretation).toBe("HISTORICAL_CONFIGURATION");
    expect(classified.previousAttempts.map((item) => item.status)).toEqual(["PARTIAL"]);
    expect(classified.previousAttempts[0]?.attempts).toHaveLength(1);

    const seeded = await seedLeague();
    const observedAt = new Date("2026-11-09T12:00:00.000Z");
    const records = [
      player(1, "Zero Goals", { appearances_overall: 0, goals_overall: 0, assists_overall: null, minutes_played_overall: 0 }),
      player(2, "Scorer", { goals_overall: 2, assists_overall: 0, appearances_overall: 3, club_team_id: 10, club_team_2_id: 11 }),
      player(3, "Unmapped", { club_team_id: 404, goals_overall: 1, assists_overall: null }),
    ];
    const index = await loadIdentityIndex(prisma, seeded.source.id);
    await persistLeaguePlayerPage(prisma, context(seeded, observedAt), records, index);
    const replay = await persistLeaguePlayerPage(
      prisma,
      context(seeded, new Date("2026-11-09T13:00:00.000Z")),
      records,
      await loadIdentityIndex(prisma, seeded.source.id),
    );
    expect(replay.membershipsInserted).toBe(0);
    expect(await prisma.playerTeamMembership.count()).toBe(4);
    const partial = await prisma.historicalImportCheckpoint.create({
      data: {
        dataSourceId: seeded.source.id,
        competitionExternalId: "England::Premier League",
        competitionName: "Premier League",
        competitionCountry: "England",
        seasonExternalId: "17146",
        seasonName: "2026/2027",
        category: "PLAYER_STATISTICS",
        configFingerprint: "page-cap",
        status: "PARTIAL",
        pagesCompleted: 1,
        pagesExpected: null,
        recordsPersisted: 1,
        attemptCount: 1,
        lastError: "The page cap was reached before pager.max_page.",
        startedAt: new Date("2026-11-09T13:25:32.000Z"),
        completedAt: new Date("2026-11-09T13:25:34.000Z"),
      },
    });
    await prisma.historicalImportAttempt.create({
      data: {
        checkpointId: partial.id,
        status: "PARTIAL",
        startedAt: new Date("2026-11-09T13:25:32.000Z"),
        completedAt: new Date("2026-11-09T13:25:34.000Z"),
        pagesFetched: 1,
        recordsPersisted: 1,
        errorMessage: "The page cap was reached before pager.max_page.",
      },
    });
    await prisma.historicalImportCheckpoint.create({
      data: {
        dataSourceId: seeded.source.id,
        competitionExternalId: "England::Premier League",
        competitionName: "Premier League",
        competitionCountry: "England",
        seasonExternalId: "17146",
        seasonName: "2026/2027",
        category: "PLAYER_STATISTICS",
        configFingerprint: "full-pages",
        status: "COMPLETED",
        pagesCompleted: 3,
        pagesExpected: 3,
        recordsPersisted: 3,
        providerTotalResults: 3,
        attemptCount: 1,
        startedAt: new Date("2026-11-09T13:33:35.000Z"),
        completedAt: new Date("2026-11-09T13:33:54.000Z"),
      },
    });
    const membershipsBefore = await prisma.playerTeamMembership.count();
    const health = await buildPlayerHealth(prisma);
    expect(await prisma.playerTeamMembership.count()).toBe(membershipsBefore);
    const partialAfter = await prisma.historicalImportCheckpoint.findUniqueOrThrow({ where: { id: partial.id } });
    expect(partialAfter.status).toBe("PARTIAL");
    expect(partialAfter.pagesCompleted).toBe(1);

    const goals = health.statisticsFields.overall.base.find((item) => item.id === "goals");
    expect(goals?.nonNullCount).toBe(3);
    expect(goals?.nullCount).toBe(0);
    expect(goals?.zeroCount).toBe(1);
    expect(goals?.completenessPercent).toBe(100);
    expect(goals?.minimum).toBe(0);
    expect(goals?.providerField).toBe("goals_overall");
    expect(goals?.providerFieldMapping).toBe("mapped");
    const assists = health.statisticsFields.overall.base.find((item) => item.id === "assists");
    expect(assists?.nonNullCount).toBe(1);
    expect(assists?.nullCount).toBe(2);
    expect(assists?.zeroCount).toBe(1);
    expect(assists?.availability).toBe("PARTIALLY_STORED");
    const starts = health.statisticsFields.overall.includeStats.find((item) => item.id === "starts");
    expect(starts?.nonNullCount).toBe(0);
    expect(starts?.zeroCount).toBe(0);
    expect(starts?.availability).toBe("UNAVAILABLE");
    expect(starts?.verification).toBe("EMPIRICALLY_ABSENT");
    expect(starts?.providerField).toBe("detailed.games_started");
    const expectedGoals = health.statisticsFields.overall.unverified.find((item) => item.id === "expectedGoals");
    expect(expectedGoals?.availability).toBe("UNVERIFIED");
    expect(expectedGoals?.verification).toBe("NOT_MAPPED");
    expect(health.inspection.clubsWithMappedMemberships).toBe(2);
    expect(health.inspection.membershipRecords).toBe(4);
    expect(health.inspection.playersWithMultipleClubMemberships).toBe(1);
    expect(health.inspection.unresolvedMemberships).toBe(1);
    expect(health.inspection.ambiguousMemberships).toBe(0);
    expect(health.inspection.playersWithNoMappedClub).toBe(1);
    expect(health.inspection.safeHistoricalSnapshots).toBe(0);
    expect(health.historicalPointInTime.currentObservationIsVerifiedHistorical).toBe(false);
    expect(health.historicalPointInTime.readyForHistoricalPointInTimeFeatures).toBe(false);
    expect(health.snapshotsByProvenance.CURRENT_OBSERVATION).toBe(3);
    expect(health.featureEngineering.usableAsHistoricalPreMatchFeatures).toBe(false);
    expect(health.featureEngineering.storedAndComplete).toContain("goals");
    expect(health.featureEngineering.unavailable).toContain("starts");
    expect(health.featureEngineering.unverified).toContain("expectedGoals");
    expect(health.checkpoints.duplicateActiveCheckpoints).toBe(false);
    expect(health.checkpoints.effective.find((item) => item.category === "PLAYER_STATISTICS")?.status).toBe("COMPLETED");
    expect(health.checkpoints.previousAttempts.some((item) => item.status === "PARTIAL")).toBe(true);

    const report = await buildPlayerCoverage({
      prisma,
      leagueManifest: null,
      currentManifest: [
        {
          name: "Premier League",
          country: "England",
          competitionExternalId: "England::Premier League",
          seasons: [{ name: "2026/2027", providerSeasonId: "17146" }],
        },
      ],
      currentSeason: "2026/2027",
      generatedAt: "2026-11-09T14:00:00.000Z",
    });
    const seasons = report.seasons as Array<Record<string, string>>;
    const premier = seasons.find((row) => row.league === "Premier League" && row.season === "2026/2027");
    expect(premier?.seasonIdentifier).toBe("AVAILABLE");
    expect(premier?.playerImportAttempted).toBe("ATTEMPTED");
    expect(premier?.playerImportCompleted).toBe("COMPLETED");
    expect(premier?.playerStatistics).toBe("PAGINATION_COMPLETED");
    expect(premier?.statisticalFieldCoverage).toContain("INCLUDE_STATS_UNAVAILABLE");
    expect(premier?.statisticalFieldCoverage).not.toContain("ALL_FIELDS");
    expect(premier?.matchLineups).toBe("NOT_CHECKED");
    expect(premier?.historicalPointInTime).toBe("NOT_READY");
    expect(report.pointInTimeConfidence).toBe("CURRENT_OBSERVATION_NOT_VERIFIED_HISTORICAL");
    expect((report.importReadiness as { readyForHistoricalPointInTimeFeatures: boolean }).readyForHistoricalPointInTimeFeatures).toBe(false);
    const earlier = seasons.find((row) => row.league === "La Liga" && row.season === "2016/2017");
    expect(earlier?.playerStatistics).toBe("NOT_CHECKED");
    expect(earlier?.statisticalFieldCoverage).toBe("NOT_CHECKED");
    expect(earlier?.historicalPointInTime).toBe("NOT_CHECKED");
    const markdown = renderPlayerCoverageMarkdown(report);
    expect(markdown).toContain("PAGINATION_COMPLETED");
    expect(markdown).toContain("NOT_CHECKED");
    expect(markdown).toContain("Unique mapped clubs: 2");
  });

  it("builds the league-players request without sending a match-details call by default", async () => {
    const urls: string[] = [];
    const client = new FootyStatsClient({
      apiKey: "secret-key",
      minIntervalMs: 0,
      maxRetries: 1,
      fetchImpl: async (input) => {
        urls.push(String(input));
        return jsonResponse({ success: true, pager: { current_page: 1, max_page: 1 }, data: [] });
      },
    });
    await client.leaguePlayers({ seasonId: "1625", page: 1, includeStats: true });
    expect(urls[0]).toContain("/league-players");
    expect(urls[0]).toContain("season_id=1625");
    expect(urls[0]).toContain("include=stats");
    expect(urls[0]).not.toContain("max_per_page");
    await expect(client.playerStats({ playerId: "9" })).resolves.toBeTruthy();
    expect(urls[1]).toContain("/player-stats");
    expect(urls[1]).toContain("player_id=9");
    expect(() => parsePlayerIngestionConfig({ provider: "footystats", historicalSnapshots: true })).toThrow(/max_time/);
  });
});

function ingestionConfig(overrides: Record<string, unknown> = {}) {
  return parsePlayerIngestionConfig({
    provider: "footystats",
    enabled: false,
    competitions: [{ name: "Premier League", country: "England" }],
    seasons: ["2026/2027"],
    includeStats: true,
    includeIndividualPlayers: false,
    includeMatchDetails: false,
    matchDetailsPath: null,
    historicalSnapshots: false,
    maxRequests: 5,
    maxPages: 2,
    maxCompetitions: 1,
    maxSeasons: 1,
    refreshCompleted: true,
    currentSeason: "2026/2027",
    ...overrides,
  });
}

function planRow(seasonId: string) {
  return {
    competitionName: "Premier League",
    country: "England",
    competitionExternalId: "England::Premier League",
    seasonName: "2026/2027",
    providerSeasonId: "1625",
    internalSeasonId: seasonId,
    currentSeason: true,
    selected: true,
    estimatedMinimumRequests: 1,
    estimatedMaximumRequests: 2,
    limitation: null,
    completedImport: null,
  };
}

function context(seeded: Awaited<ReturnType<typeof seedLeague>>, observedAt: Date) {
  return {
    dataSourceId: seeded.source.id,
    seasonId: seeded.season.id,
    seasonExternalId: "1625",
    importRunId: seeded.run.id,
    fetchedAt: observedAt,
    observedAt,
    currentSeason: true,
    maxTime: null,
    publishedAt: null,
    requestParameters: { season_id: "1625", page: 1, include: "stats", max_time: null },
    endpoint: "/league-players",
  };
}

function player(id: number, name: string, extras: Record<string, unknown> = {}) {
  return {
    id,
    full_name: name,
    club_team_id: 10,
    club_team_2_id: -1,
    position: "Forward",
    nationality: "England",
    appearances_overall: 4,
    minutes_played_overall: 300,
    goals_overall: 1,
    assists_overall: null,
    ...extras,
  };
}

function page(data: unknown[], maxPage = 1): LeaguePlayerPage {
  return { data, pager: { max_page: maxPage, total_results: data.length }, fetchedAt: "2026-11-09T12:00:00.000Z" };
}

function trackingSource(calls: number[], pages: LeaguePlayerPage[]): PlayerPageSource {
  return {
    async fetchLeaguePlayers(input) {
      calls.push(input.page);
      const body = pages[input.page - 1] ?? page([]);
      return body;
    },
  };
}

function failingSource(error: Error): PlayerPageSource {
  return {
    async fetchLeaguePlayers() {
      throw error;
    },
  };
}

async function seedLeague() {
  const source = await prisma.dataSource.create({
    data: { identifier: "footystats", name: "FootyStats", description: "FootyStats football data API" },
  });
  const competition = await prisma.competition.create({
    data: { name: "Premier League", country: "England", type: "LEAGUE", category: "DOMESTIC_LEAGUE" },
  });
  const season = await prisma.season.create({ data: { competitionId: competition.id, name: "2026/2027" } });
  await prisma.providerEntityMapping.create({
    data: { dataSourceId: source.id, entityType: "SEASON", externalId: "1625", seasonId: season.id },
  });
  const home = await prisma.team.create({ data: { name: "Arsenal", country: "England" } });
  const away = await prisma.team.create({ data: { name: "Chelsea", country: "England" } });
  await prisma.providerEntityMapping.create({
    data: { dataSourceId: source.id, entityType: "TEAM", externalId: "10", teamId: home.id },
  });
  await prisma.providerEntityMapping.create({
    data: { dataSourceId: source.id, entityType: "TEAM", externalId: "11", teamId: away.id },
  });
  const run = await prisma.dataIngestionRun.create({ data: { dataSourceId: source.id, status: "RUNNING" } });
  return { source, season, home, away, run };
}

function storedCheckpoint(input: {
  id: string;
  status: StoredCheckpoint["status"];
  pagesCompleted: number;
  pagesExpected: number | null;
  fingerprint: string;
  createdAt: string;
  completedAt: string;
  updatedAt: string;
}): StoredCheckpoint {
  return {
    id: input.id,
    competitionName: "Premier League",
    competitionCountry: "England",
    competitionExternalId: "England::Premier League",
    seasonName: "2026/2027",
    seasonExternalId: "17146",
    category: "PLAYER_STATISTICS",
    configFingerprint: input.fingerprint,
    status: input.status,
    pagesCompleted: input.pagesCompleted,
    pagesExpected: input.pagesExpected,
    recordsPersisted: input.pagesCompleted,
    providerTotalResults: input.pagesExpected === null ? null : 533,
    attemptCount: 1,
    lastError: input.status === "PARTIAL" ? "The page cap was reached before pager.max_page." : null,
    startedAt: new Date(input.createdAt),
    completedAt: new Date(input.completedAt),
    updatedAt: new Date(input.updatedAt),
    createdAt: new Date(input.createdAt),
    attempts: [
      {
        id: `${input.id}-attempt`,
        status: input.status,
        startedAt: new Date(input.createdAt),
        completedAt: new Date(input.completedAt),
        pagesFetched: input.pagesCompleted,
        recordsPersisted: input.pagesCompleted,
        errorMessage: input.status === "PARTIAL" ? "The page cap was reached before pager.max_page." : null,
      },
    ],
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}
