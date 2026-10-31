import { Inject, Injectable } from "@nestjs/common";
import type { OverviewStatistics } from "@football-analytics/shared";
import { PrismaService } from "../database/prisma.service.js";

@Injectable()
export class StatisticsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async overview(): Promise<OverviewStatistics> {
    const now = new Date();
    const [competitions, seasons, teams, matches, finishedMatches, upcomingMatches, oddsSnapshots, last] =
      await Promise.all([
        this.prisma.db.competition.count(),
        this.prisma.db.season.count(),
        this.prisma.db.team.count(),
        this.prisma.db.match.count(),
        this.prisma.db.match.count({ where: { status: "FINISHED" } }),
        this.prisma.db.match.count({ where: { status: "SCHEDULED", kickoffTime: { gt: now } } }),
        this.prisma.db.oddsSnapshot.count(),
        this.prisma.db.dataIngestionRun.findFirst({
          where: { status: "SUCCEEDED" },
          orderBy: { completedAt: "desc" },
          include: { dataSource: true },
        }),
      ]);

    return {
      competitions,
      seasons,
      teams,
      matches,
      finishedMatches,
      upcomingMatches,
      oddsSnapshots,
      lastSuccessfulIngestion: last
        ? {
            id: last.id,
            completedAt: last.completedAt?.toISOString() ?? null,
            dataSourceIdentifier: last.dataSource.identifier,
            dataSourceName: last.dataSource.name,
          }
        : null,
    };
  }
}
