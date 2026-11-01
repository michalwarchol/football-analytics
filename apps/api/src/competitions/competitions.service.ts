import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { CompetitionSummary, SeasonSummary } from "@football-analytics/shared";
import { toIso } from "../common/map.js";
import { PrismaService } from "../database/prisma.service.js";

@Injectable()
export class CompetitionsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async list(): Promise<CompetitionSummary[]> {
    const competitions = await this.prisma.db.competition.findMany({
      orderBy: [{ country: "asc" }, { name: "asc" }],
      include: { seasons: { orderBy: { name: "asc" }, select: { id: true, name: true } } },
    });
    return competitions.map((competition) => ({
      id: competition.id,
      name: competition.name,
      country: competition.country,
      type: competition.type,
      category: competition.category,
      seasonCount: competition.seasons.length,
      seasons: competition.seasons,
    }));
  }

  async seasons(competitionId: string): Promise<SeasonSummary[]> {
    const competition = await this.prisma.db.competition.findUnique({ where: { id: competitionId } });
    if (!competition) {
      throw new NotFoundException(`Competition ${competitionId} was not found`);
    }
    const seasons = await this.prisma.db.season.findMany({
      where: { competitionId },
      orderBy: { name: "asc" },
      include: { _count: { select: { matches: true } } },
    });
    return seasons.map((season) => ({
      id: season.id,
      competitionId: season.competitionId,
      name: season.name,
      startDate: toIso(season.startDate),
      endDate: toIso(season.endDate),
      matchCount: season._count.matches,
    }));
  }
}
