import { Module } from "@nestjs/common";
import { DataSourcesModule } from "../data-sources/data-sources.module.js";
import { IngestionRunsController } from "./ingestion-runs.controller.js";

@Module({
  imports: [DataSourcesModule],
  controllers: [IngestionRunsController],
})
export class IngestionModule {}
