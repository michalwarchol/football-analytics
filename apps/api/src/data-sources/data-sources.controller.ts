import { Controller, Get, Inject } from "@nestjs/common";
import { ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { DataSourcesService } from "./data-sources.service.js";

@ApiTags("data-sources")
@Controller("data-sources")
export class DataSourcesController {
  constructor(@Inject(DataSourcesService) private readonly dataSources: DataSourcesService) {}

  @Get()
  @ApiOkResponse({ description: "Registered data providers and the latest ingestion run" })
  list() {
    return this.dataSources.list();
  }
}
