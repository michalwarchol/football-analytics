import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { Page, TeamDetail, TeamSummary } from "@football-analytics/shared";
import { PrismaService } from "../database/prisma.service.js";
import type { TeamQueryDto } from "./team-query.dto.js";

@Injectable()
export class TeamsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async list(query: TeamQueryDto): Promise<Page<TeamSummary>> {
    const where = query.search
      ? { name: { contains: query.search, mode: "insensitive" as const } }
      : {};
    const [total, teams] = await Promise.all([
      this.prisma.db.team.count({ where }),
      this.prisma.db.team.findMany({
        where,
        orderBy: { name: "asc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);
    return {
      data: teams.map((team) => ({
        id: team.id,
        name: team.name,
        shortName: team.shortName,
        country: team.country,
        foundedYear: team.foundedYear,
      })),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async get(id: string): Promise<TeamDetail> {
    const team = await this.prisma.db.team.findUnique({
      where: { id },
      include: { _count: { select: { homeMatches: true, awayMatches: true } } },
    });
    if (!team) {
      throw new NotFoundException(`Team ${id} was not found`);
    }
    return {
      id: team.id,
      name: team.name,
      shortName: team.shortName,
      country: team.country,
      foundedYear: team.foundedYear,
      matchCount: team._count.homeMatches + team._count.awayMatches,
    };
  }
}
