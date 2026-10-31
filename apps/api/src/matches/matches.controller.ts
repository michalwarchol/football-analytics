import { Controller, Get, Inject, Param, ParseUUIDPipe, Query } from "@nestjs/common";
import { ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { MatchQueryDto } from "./match-query.dto.js";
import { MatchesService } from "./matches.service.js";

@ApiTags("matches")
@Controller("matches")
export class MatchesController {
  constructor(@Inject(MatchesService) private readonly matches: MatchesService) {}

  @Get()
  @ApiOkResponse({ description: "Paginated matches. Ordered by kickoff, newest first." })
  list(@Query() query: MatchQueryDto) {
    return this.matches.list(query);
  }

  @Get(":id")
  @ApiOkResponse({ description: "One match, including stored statistics" })
  get(@Param("id", new ParseUUIDPipe()) id: string) {
    return this.matches.get(id);
  }
}
