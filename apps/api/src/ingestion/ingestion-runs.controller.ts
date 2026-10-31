import { Controller, Get, Inject, Query } from "@nestjs/common";
import { ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { PaginationQueryDto } from "../common/pagination.dto.js";
import { DataSourcesService } from "../data-sources/data-sources.service.js";

@ApiTags("ingestion")
@Controller("ingestion-runs")
export class IngestionRunsController {
  constructor(@Inject(DataSourcesService) private readonly dataSources: DataSourcesService) {}

  @Get()
  @ApiOkResponse({ description: "Read-only ingestion history. Imports are started from the CLI." })
  list(@Query() query: PaginationQueryDto) {
    return this.dataSources.runs(query);
  }
}
