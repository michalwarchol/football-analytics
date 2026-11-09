import { Controller, Get, Inject, Param, ParseUUIDPipe, Query } from "@nestjs/common";
import { ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { EvaluationQueryDto, FixtureGroupQueryDto, PredictionQueryDto, UpcomingQueryDto } from "./prediction-query.dto.js";
import { PredictionsService } from "./predictions.service.js";

@ApiTags("predictions")
@Controller()
export class PredictionsController {
  constructor(@Inject(PredictionsService) private readonly predictions: PredictionsService) {}

  @Get("fixtures/upcoming")
  @ApiOkResponse({ description: "Scheduled and postponed fixtures. Probabilities are not guaranteed outcomes." })
  upcoming(@Query() query: UpcomingQueryDto) {
    return this.predictions.upcoming(query);
  }

  @Get("predictions")
  @ApiOkResponse({ description: "Immutable prospective predictions. Retrospective rows are not returned." })
  list(@Query() query: PredictionQueryDto) {
    return this.predictions.list(query);
  }

  @Get("predictions/evaluation")
  @ApiOkResponse({ description: "Prospective evaluation summary. This is separate from retrospective reports." })
  evaluation(@Query() query: EvaluationQueryDto) {
    return this.predictions.evaluation(query);
  }

  @Get("predictions/opportunities")
  @ApiOkResponse({ description: "Next domestic fixtures and the manual prediction window. This does not schedule a run." })
  opportunities() {
    return this.predictions.upcomingOpportunities();
  }

  @Get("predictions/fixtures")
  @ApiOkResponse({ description: "Prospective predictions grouped by fixture, policy, and scheduled kickoff. Pagination counts fixtures." })
  fixtures(@Query() query: FixtureGroupQueryDto) {
    return this.predictions.fixtures(query);
  }

  @Get("predictions/summary")
  @ApiOkResponse({ description: "Ledger totals for the current filters. Independent of the current page." })
  summary(@Query() query: FixtureGroupQueryDto) {
    return this.predictions.summary(query);
  }

  @Get("predictions/:id")
  @ApiOkResponse({ description: "One prospective prediction" })
  get(@Param("id", new ParseUUIDPipe()) id: string) {
    return this.predictions.get(id);
  }

  @Get("models/prospective")
  @ApiOkResponse({ description: "Frozen prospective model versions" })
  models() {
    return this.predictions.models();
  }
}
