import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@football-analytics/database";
import type { MatchDetail, MatchListItem, Page } from "@football-analytics/shared";
import { toNumber } from "../common/map.js";
import { PrismaService } from "../database/prisma.service.js";
import type { MatchQueryDto } from "./match-query.dto.js";

const matchInclude = {
  homeTeam: { select: { id: true, name: true } },
  awayTeam: { select: { id: true, name: true } },
  season: {
    select: {
      id: true,
      name: true,
      competition: { select: { id: true, name: true, country: true } },
    },
  },
} satisfies Prisma.MatchInclude;

type MatchRow = Prisma.MatchGetPayload<{ include: typeof matchInclude }>;

@Injectable()
export class MatchesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async list(query: MatchQueryDto): Promise<Page<MatchListItem>> {
    const where = this.buildWhere(query);
    const [total, matches] = await Promise.all([
      this.prisma.db.match.count({ where }),
      this.prisma.db.match.findMany({
        where,
        include: matchInclude,
        orderBy: { kickoffTime: "desc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);
    return {
      data: matches.map(toMatchListItem),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async get(id: string): Promise<MatchDetail> {
    const match = await this.prisma.db.match.findUnique({
      where: { id },
      include: {
        ...matchInclude,
        statistics: {
          include: {
            team: { select: { id: true, name: true } },
            dataSource: { select: { id: true, identifier: true } },
          },
          orderBy: [{ teamId: "asc" }, { dataSourceId: "asc" }],
        },
        _count: { select: { oddsSnapshots: true } },
      },
    });
    if (!match) {
      throw new NotFoundException(`Match ${id} was not found`);
    }
    return {
      ...toMatchListItem(match),
      statistics: match.statistics.map((stat) => ({
        teamId: stat.teamId,
        teamName: stat.team.name,
        dataSourceId: stat.dataSourceId,
        dataSourceIdentifier: stat.dataSource.identifier,
        possession: toNumber(stat.possession),
        shots: stat.shots,
        shotsOnTarget: stat.shotsOnTarget,
        corners: stat.corners,
        fouls: stat.fouls,
        yellowCards: stat.yellowCards,
        redCards: stat.redCards,
        xG: toNumber(stat.xG),
        xGA: toNumber(stat.xGA),
      })),
      oddsSnapshotCount: match._count.oddsSnapshots,
    };
  }

  private buildWhere(query: MatchQueryDto): Prisma.MatchWhereInput {
    const filters: Prisma.MatchWhereInput[] = [];
    if (query.status) {
      filters.push({ status: query.status });
    }
    if (query.seasonId) {
      filters.push({ seasonId: query.seasonId });
    }
    if (query.competitionId) {
      filters.push({ season: { competitionId: query.competitionId } });
    }
    if (query.teamId) {
      filters.push({ OR: [{ homeTeamId: query.teamId }, { awayTeamId: query.teamId }] });
    }
    if (query.from || query.to) {
      filters.push({
        kickoffTime: {
          ...(query.from ? { gte: new Date(query.from) } : {}),
          ...(query.to ? { lte: new Date(query.to) } : {}),
        },
      });
    }
    if (query.search) {
      filters.push({
        OR: [
          { homeTeam: { name: { contains: query.search, mode: "insensitive" } } },
          { awayTeam: { name: { contains: query.search, mode: "insensitive" } } },
        ],
      });
    }
    return filters.length > 0 ? { AND: filters } : {};
  }
}

function toMatchListItem(match: MatchRow): MatchListItem {
  return {
    id: match.id,
    kickoffTime: match.kickoffTime.toISOString(),
    kickoffPrecision: match.kickoffPrecision,
    status: match.status,
    homeGoals: match.homeGoals,
    awayGoals: match.awayGoals,
    venue: match.venue,
    round: match.round,
    competition: match.season.competition,
    season: { id: match.season.id, name: match.season.name },
    homeTeam: match.homeTeam,
    awayTeam: match.awayTeam,
  };
}
