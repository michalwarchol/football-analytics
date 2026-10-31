import { Controller, Get, Inject } from "@nestjs/common";
import { ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { StatisticsService } from "./statistics.service.js";

@ApiTags("statistics")
@Controller("statistics")
export class StatisticsController {
  constructor(@Inject(StatisticsService) private readonly statistics: StatisticsService) {}

  @Get("overview")
  @ApiOkResponse({ description: "Counts of stored football data. Empty counts are real zeros." })
  overview() {
    return this.statistics.overview();
  }
}
