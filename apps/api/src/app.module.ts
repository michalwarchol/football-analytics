import { Module } from "@nestjs/common";
import { CompetitionsModule } from "./competitions/competitions.module.js";
import { DatabaseModule } from "./database/database.module.js";
import { DataSourcesModule } from "./data-sources/data-sources.module.js";
import { HealthModule } from "./health/health.module.js";
import { IngestionModule } from "./ingestion/ingestion.module.js";
import { MatchesModule } from "./matches/matches.module.js";
import { PredictionsModule } from "./predictions/predictions.module.js";
import { StatisticsModule } from "./statistics/statistics.module.js";
import { TeamsModule } from "./teams/teams.module.js";

@Module({
  imports: [
    DatabaseModule,
    HealthModule,
    CompetitionsModule,
    TeamsModule,
    MatchesModule,
    PredictionsModule,
    DataSourcesModule,
    IngestionModule,
    StatisticsModule,
  ],
})
export class AppModule {}
