import { Controller, Get, Inject, Param, ParseUUIDPipe, Query } from "@nestjs/common";
import { ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { TeamQueryDto } from "./team-query.dto.js";
import { TeamsService } from "./teams.service.js";

@ApiTags("teams")
@Controller("teams")
export class TeamsController {
  constructor(@Inject(TeamsService) private readonly teams: TeamsService) {}

  @Get()
  @ApiOkResponse({ description: "Teams imported into the local database" })
  list(@Query() query: TeamQueryDto) {
    return this.teams.list(query);
  }

  @Get(":id")
  @ApiOkResponse({ description: "One team" })
  get(@Param("id", new ParseUUIDPipe()) id: string) {
    return this.teams.get(id);
  }
}
