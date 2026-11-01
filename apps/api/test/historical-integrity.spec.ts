import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient, Prisma } from "@football-analytics/database";
import { resolveTeamMapping } from "../src/ingestion/entity-resolution.js";
import { persistNormalizedDataset } from "../src/ingestion/persist.js";
import { checksumPayload } from "../src/ingestion/quality.js";
import {
  kickoffIsVerifiedInstant,
  oddsUsableBeforeCutoff,
  snapshotUsableBeforeCutoff,
} from "../src/ingestion/point-in-time.js";
import type { NormalizedDataset, NormalizedMatch } from "../src/ingestion/types.js";

const prisma = createPrismaClient();

function match(overrides: Partial<NormalizedMatch> = {}): NormalizedMatch {
  const externalId = overrides.externalId ?? "match-1";
  return {
    externalId,
    homeTeamExternalId: "home",
    awayTeamExternalId: "away",
    kickoffTime: "2018-08-10T19:00:00.000Z",
    kickoffPrecision: "INSTANT",
    status: "FINISHED",
    homeGoals: 1,
    awayGoals: 0,
    venue: null,
    round: "1",
    statistics: [
      {
        teamExternalId: "home",
        possession: null,
        shots: 5,
        shotsOnTarget: 2,
        corners: null,
        fouls: null,
        yellowCards: null,
        redCards: null,
        xG: 1.2,
        xGA: 0.4,
        additionalMetrics: null,
      },
    ],
    odds: [],
    snapshots: [],
    raw: {
      category: "MATCH",
      externalId,
      payload: { id: externalId },
      fetchedAt: "2026-10-31T12:00:00.000Z",
      sourceUpdatedAt: null,
      checksum: checksumPayload({ id: externalId }),
    },
    ...overrides,
  };
}

function dataset(matches: NormalizedMatch[], source = { identifier: "integrity-a", name: "Integrity A" }): NormalizedDataset {
  return {
    source,
    competition: {
      externalId: "premier-league",
      name: "Premier League",
      country: "England",
      type: "LEAGUE",
    },
    season: { externalId: "2018", name: "2018/2019" },
    teams: [
      { externalId: "home", name: "Arsenal", shortName: null, country: "England", foundedYear: null },
      { externalId: "away", name: "Chelsea", shortName: null, country: "England", foundedYear: null },
    ],
    matches,
    issues: [],
    rejectedRecords: 0,
  };
}

describe("historical integrity", () => {
  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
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
        "TeamMappingReview",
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

  it("reimports the same match without creating another row", async () => {
    const input = dataset([match()]);
    const first = await persistNormalizedDataset(prisma, input);
    const created = await prisma.match.findFirstOrThrow();
    const second = await persistNormalizedDataset(prisma, input);
    const stored = await prisma.match.findMany();
    expect(first.insertedRecords).toBe(1);
    expect(second.insertedRecords).toBe(0);
    expect(second.updatedRecords).toBe(0);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.id).toBe(created.id);
  });

  it("keeps the internal match id when kickoff changes", async () => {
    const input = dataset([match()]);
    await persistNormalizedDataset(prisma, input);
    const created = await prisma.match.findFirstOrThrow();
    const rescheduled = dataset([
      match({
        kickoffTime: "2018-08-12T14:00:00.000Z",
        status: "SCHEDULED",
        homeGoals: null,
        awayGoals: null,
        raw: {
          ...match().raw,
          payload: { id: "match-1", kickoff: "2018-08-12" },
          checksum: checksumPayload({ id: "match-1", kickoff: "2018-08-12" }),
        },
      }),
    ]);
    const second = await persistNormalizedDataset(prisma, rescheduled);
    const stored = await prisma.match.findMany();
    expect(second.updatedRecords).toBe(1);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.id).toBe(created.id);
    expect(stored[0]?.kickoffTime.toISOString()).toBe("2018-08-12T14:00:00.000Z");
    expect(stored[0]?.kickoffPrecision).toBe("INSTANT");
  });

  it("links one team from two providers only after an explicit decision", async () => {
    const sourceA = await prisma.dataSource.create({ data: { identifier: "provider-a", name: "Provider A" } });
    const sourceB = await prisma.dataSource.create({ data: { identifier: "provider-b", name: "Provider B" } });
    const created = await resolveTeamMapping(prisma, {
      dataSourceId: sourceA.id,
      externalId: "a-arsenal",
      team: { name: "Arsenal", country: "England", category: "SENIOR", competitionId: null },
      decision: { type: "create" },
    });
    const inspected = await resolveTeamMapping(prisma, {
      dataSourceId: sourceB.id,
      externalId: "b-arsenal",
      team: { name: "arsenal", country: "England", category: "SENIOR", competitionId: null },
      decision: { type: "inspect" },
    });
    expect(created.status).toBe("created");
    expect(inspected.status).toBe("suggestion");
    expect(inspected.teamId).toBe(created.teamId);
    expect(await prisma.providerEntityMapping.count({ where: { entityType: "TEAM" } })).toBe(1);

    const similar = await resolveTeamMapping(prisma, {
      dataSourceId: sourceB.id,
      externalId: "b-arsenal-fc",
      team: { name: "Arsenal FC", country: "England", category: "SENIOR", competitionId: null },
      decision: { type: "inspect" },
    });
    expect(similar.status).toBe("none");

    const linked = await resolveTeamMapping(prisma, {
      dataSourceId: sourceB.id,
      externalId: "b-arsenal",
      team: { name: "Arsenal", country: "England", category: "SENIOR", competitionId: null },
      decision: { type: "link", teamId: created.teamId ?? "" },
    });
    expect(linked.status).toBe("linked");
    expect(linked.teamId).toBe(created.teamId);
    expect(await prisma.team.count({ where: { name: "Arsenal" } })).toBe(1);
    expect(await prisma.providerEntityMapping.count({ where: { teamId: created.teamId, entityType: "TEAM" } })).toBe(2);
  });

  it("reports a conflict when a provider id is linked to two teams", async () => {
    const source = await prisma.dataSource.create({ data: { identifier: "provider-a", name: "Provider A" } });
    const first = await resolveTeamMapping(prisma, {
      dataSourceId: source.id,
      externalId: "team-1",
      team: { name: "Arsenal", country: "England", category: "SENIOR", competitionId: null },
      decision: { type: "create" },
    });
    const other = await prisma.team.create({ data: { name: "Arsenal Women", category: "WOMEN", country: "England" } });
    const conflict = await resolveTeamMapping(prisma, {
      dataSourceId: source.id,
      externalId: "team-1",
      team: { name: "Arsenal", country: "England", category: "SENIOR", competitionId: null },
      decision: { type: "link", teamId: other.id },
    });
    expect(conflict.status).toBe("conflict");
    expect(conflict.teamId).toBe(first.teamId);
    expect(await prisma.providerEntityMapping.count()).toBe(1);
  });

  it("keeps provider-specific expected goals side by side", async () => {
    const sourceA = await prisma.dataSource.create({ data: { identifier: "footystats", name: "FootyStats" } });
    const sourceB = await prisma.dataSource.create({ data: { identifier: "statsbomb", name: "StatsBomb" } });
    await persistNormalizedDataset(
      prisma,
      dataset([match()], { identifier: "footystats", name: "FootyStats" }),
    );
    const home = await prisma.team.findFirstOrThrow({ where: { name: "Arsenal" } });
    const away = await prisma.team.findFirstOrThrow({ where: { name: "Chelsea" } });
    await resolveTeamMapping(prisma, {
      dataSourceId: sourceB.id,
      externalId: "sb-home",
      team: { name: "Arsenal", country: "England", category: null, competitionId: null },
      decision: { type: "link", teamId: home.id },
    });
    await resolveTeamMapping(prisma, {
      dataSourceId: sourceB.id,
      externalId: "sb-away",
      team: { name: "Chelsea", country: "England", category: null, competitionId: null },
      decision: { type: "link", teamId: away.id },
    });
    const second = dataset(
      [
        match({
          externalId: "sb-match",
          homeTeamExternalId: "sb-home",
          awayTeamExternalId: "sb-away",
          statistics: [
            {
              teamExternalId: "sb-home",
              possession: null,
              shots: null,
              shotsOnTarget: null,
              corners: null,
              fouls: null,
              yellowCards: null,
              redCards: null,
              xG: 1.8,
              xGA: 0.7,
              additionalMetrics: null,
            },
          ],
          raw: {
            category: "MATCH",
            externalId: "sb-match",
            payload: { id: "sb-match" },
            fetchedAt: "2026-10-31T12:00:00.000Z",
            sourceUpdatedAt: null,
            checksum: checksumPayload({ id: "sb-match" }),
          },
        }),
      ],
      { identifier: "statsbomb", name: "StatsBomb" },
    );
    second.teams = [
      { externalId: "sb-home", name: "Arsenal", shortName: null, country: "England", foundedYear: null },
      { externalId: "sb-away", name: "Chelsea", shortName: null, country: "England", foundedYear: null },
    ];
    await persistNormalizedDataset(prisma, second);

    const rows = await prisma.matchStatistics.findMany({
      where: { teamId: home.id },
      include: { dataSource: true },
      orderBy: { dataSource: { identifier: "asc" } },
    });
    expect(await prisma.match.count()).toBe(1);
    expect(rows.map((row) => [row.dataSource.identifier, row.xG?.toNumber()])).toEqual([
      ["footystats", 1.2],
      ["statsbomb", 1.8],
    ]);

    const player = await prisma.player.create({ data: { name: "Sample Forward" } });
    const fixture = await prisma.match.findFirstOrThrow();
    await prisma.playerMatchStatistics.createMany({
      data: [
        {
          playerId: player.id,
          matchId: fixture.id,
          teamId: home.id,
          dataSourceId: sourceA.id,
          expectedGoals: 0.4,
        },
        {
          playerId: player.id,
          matchId: fixture.id,
          teamId: home.id,
          dataSourceId: sourceB.id,
          expectedGoals: 0.55,
        },
      ],
    });
    expect(await prisma.playerMatchStatistics.count()).toBe(2);
  });

  it("stores different totals lines as different prices", async () => {
    const input = dataset([
      match({
        odds: [
          {
            bookmaker: "pinnacle",
            market: "totals",
            period: "FULL_TIME",
            line: 1.5,
            providerMarketId: "over-1.5",
            selection: "over",
            decimalOdds: 1.4,
            capturedAt: "2018-08-10T12:00:00.000Z",
            timingKnown: true,
          },
          {
            bookmaker: "pinnacle",
            market: "totals",
            period: "FULL_TIME",
            line: 2.5,
            providerMarketId: "over-2.5",
            selection: "over",
            decimalOdds: 1.91,
            capturedAt: "2018-08-10T12:00:00.000Z",
            timingKnown: true,
          },
          {
            bookmaker: "pinnacle",
            market: "totals",
            period: "FULL_TIME",
            line: 2.5,
            providerMarketId: "under-2.5",
            selection: "under",
            decimalOdds: 1.95,
            capturedAt: "2018-08-10T12:00:00.000Z",
            timingKnown: true,
          },
        ],
      }),
    ]);
    await persistNormalizedDataset(prisma, input);
    const rows = await prisma.oddsSnapshot.findMany({ orderBy: [{ line: "asc" }, { selection: "asc" }] });
    expect(rows.map((row) => [row.selection, row.line?.toNumber(), row.providerMarketId])).toEqual([
      ["over", 1.5, "over-1.5"],
      ["over", 2.5, "over-2.5"],
      ["under", 2.5, "under-2.5"],
    ]);
  });

  it("rejects invalid odds and negative goals", async () => {
    const input = dataset([
      match({
        odds: [
          {
            bookmaker: "pinnacle",
            market: "totals",
            period: "FULL_TIME",
            line: 2.5,
            providerMarketId: "bad",
            selection: "over",
            decimalOdds: 0.8,
            capturedAt: "2018-08-10T12:00:00.000Z",
            timingKnown: true,
          },
        ],
      }),
    ]);
    const result = await persistNormalizedDataset(prisma, input);
    expect(result.issues.some((issue) => issue.code === "invalid_odds")).toBe(true);
    expect(await prisma.oddsSnapshot.count()).toBe(0);

    const stored = await prisma.match.findFirstOrThrow();
    const source = await prisma.dataSource.findFirstOrThrow();
    await expect(
      prisma.oddsSnapshot.create({
        data: {
          matchId: stored.id,
          dataSourceId: source.id,
          bookmaker: "pinnacle",
          market: "1x2",
          period: "FULL_TIME",
          selection: "home",
          decimalOdds: 1,
          capturedAt: new Date("2018-08-10T12:00:00.000Z"),
          timingKnown: true,
        },
      }),
    ).rejects.toThrow(/OddsSnapshot_decimal_odds_check/);

    await expect(
      prisma.match.update({
        where: { id: stored.id },
        data: { homeGoals: -1 },
      }),
    ).rejects.toThrow(/Match_goals_non_negative_check/);

    const outsider = await prisma.team.create({ data: { name: "Outsider" } });
    await expect(
      prisma.matchStatistics.create({
        data: {
          matchId: stored.id,
          teamId: outsider.id,
          dataSourceId: source.id,
          shots: 1,
        },
      }),
    ).rejects.toThrow(/not a participant/);
  });

  it("leaves unknown publication times null and does not invent them on reimport", async () => {
    const snapshot = {
      teamExternalId: "home",
      asOf: "2018-08-10T19:00:00.000Z",
      periodStart: null,
      periodEnd: null,
      publishedAt: null,
      fetchedAt: "2026-10-31T12:00:00.000Z",
      availability: "UNKNOWN" as const,
      statistics: { preMatchOverallPpg: 1.4 },
    };
    await persistNormalizedDataset(prisma, dataset([match({ snapshots: [snapshot] })]));
    await persistNormalizedDataset(
      prisma,
      dataset([
        match({
          snapshots: [{ ...snapshot, fetchedAt: "2026-11-01T12:00:00.000Z" }],
          raw: {
            ...match().raw,
            fetchedAt: "2026-11-01T12:00:00.000Z",
            checksum: checksumPayload({ id: "match-1", fetch: 2 }),
          },
        }),
      ]),
    );
    const stored = await prisma.teamStatisticsSnapshot.findFirstOrThrow();
    expect(stored.publishedAt).toBeNull();
    expect(stored.periodStart).toBeNull();
    expect(stored.periodEnd).toBeNull();
    expect(stored.availability).toBe("UNKNOWN");
    expect(stored.fetchedAt.toISOString()).toBe("2026-10-31T12:00:00.000Z");
    expect(stored.asOf.toISOString()).toBe("2018-08-10T19:00:00.000Z");

    await persistNormalizedDataset(
      prisma,
      dataset([
        match({
          snapshots: [
            {
              ...snapshot,
              publishedAt: "2018-08-10T18:00:00.000Z",
              availability: "PUBLISHED",
            },
          ],
        }),
      ]),
    );
    const filled = await prisma.teamStatisticsSnapshot.findFirstOrThrow();
    expect(filled.publishedAt?.toISOString()).toBe("2018-08-10T18:00:00.000Z");
    expect(filled.availability).toBe("PUBLISHED");
    expect(filled.fetchedAt.toISOString()).toBe("2026-10-31T12:00:00.000Z");
  });

  it("excludes unverified history and future observations from point-in-time features", async () => {
    const cutoff = new Date("2018-08-10T15:00:00.000Z");
    await persistNormalizedDataset(
      prisma,
      dataset([
        match({
          kickoffPrecision: "DATE_ONLY",
          kickoffTime: "2018-08-10T00:00:00.000Z",
          odds: [
            {
              bookmaker: "unspecified",
              market: "1x2",
              period: "FULL_TIME",
              line: null,
              providerMarketId: "odds_ft_1",
              selection: "home",
              decimalOdds: 1.8,
              capturedAt: null,
              timingKnown: false,
            },
          ],
          snapshots: [
            {
              teamExternalId: "home",
              asOf: "2018-08-10T12:00:00.000Z",
              periodStart: null,
              periodEnd: null,
              publishedAt: null,
              fetchedAt: "2026-10-31T12:00:00.000Z",
              availability: "UNKNOWN",
              statistics: { preMatchOverallPpg: 1.4 },
            },
          ],
        }),
      ]),
    );
    const storedMatch = await prisma.match.findFirstOrThrow();
    const snapshot = await prisma.teamStatisticsSnapshot.findFirstOrThrow();
    const odds = await prisma.oddsSnapshot.findFirstOrThrow();
    expect(storedMatch.kickoffPrecision).toBe("DATE_ONLY");
    expect(kickoffIsVerifiedInstant(storedMatch.kickoffPrecision)).toBe(false);
    expect(kickoffIsVerifiedInstant("CLOCK_WITHOUT_ZONE")).toBe(false);
    expect(kickoffIsVerifiedInstant("INSTANT")).toBe(true);
    expect(
      snapshotUsableBeforeCutoff({
        asOf: snapshot.asOf,
        publishedAt: snapshot.publishedAt,
        availability: snapshot.availability,
        cutoff,
      }),
    ).toBe(false);
    expect(
      snapshotUsableBeforeCutoff({
        asOf: new Date("2018-08-10T12:00:00.000Z"),
        publishedAt: new Date("2018-08-10T16:00:00.000Z"),
        availability: "PUBLISHED",
        cutoff,
      }),
    ).toBe(false);
    expect(
      snapshotUsableBeforeCutoff({
        asOf: new Date("2018-08-10T12:00:00.000Z"),
        publishedAt: new Date("2018-08-10T11:00:00.000Z"),
        availability: "PUBLISHED",
        cutoff,
      }),
    ).toBe(true);
    expect(
      oddsUsableBeforeCutoff({
        timingKnown: odds.timingKnown,
        capturedAt: odds.capturedAt,
        cutoff,
      }),
    ).toBe(false);
  });

  it("stores raw statistics and odds payloads under categories that are not entity mappings", async () => {
    const source = await prisma.dataSource.create({ data: { identifier: "provider-a", name: "Provider A" } });
    await prisma.rawProviderRecord.create({
      data: {
        dataSourceId: source.id,
        category: "ODDS",
        externalId: "price-1",
        payload: { price: 1.9 },
        fetchedAt: new Date("2026-10-31T12:00:00.000Z"),
        checksum: "odds-checksum",
      },
    });
    await prisma.rawProviderRecord.create({
      data: {
        dataSourceId: source.id,
        category: "STATISTICS",
        externalId: "price-1",
        payload: { xG: 1.1 },
        fetchedAt: new Date("2026-10-31T12:00:00.000Z"),
        checksum: "stats-checksum",
      },
    });
    const again = prisma.rawProviderRecord.create({
      data: {
        dataSourceId: source.id,
        category: "ODDS",
        externalId: "price-1",
        payload: { price: 1.9 },
        fetchedAt: new Date("2026-10-31T13:00:00.000Z"),
        checksum: "odds-checksum",
      },
    });
    await expect(again).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(await prisma.rawProviderRecord.count()).toBe(2);
    expect(await prisma.providerEntityMapping.count()).toBe(0);
  });
});
