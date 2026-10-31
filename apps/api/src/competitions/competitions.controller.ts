import { Controller, Get, Inject, Param, ParseUUIDPipe } from "@nestjs/common";
import { ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { CompetitionsService } from "./competitions.service.js";

@ApiTags("competitions")
@Controller("competitions")
export class CompetitionsController {
  constructor(@Inject(CompetitionsService) private readonly competitions: CompetitionsService) {}

  @Get()
  @ApiOkResponse({ description: "Competitions and their season names" })
  list() {
    return this.competitions.list();
  }

  @Get(":id/seasons")
  @ApiOkResponse({ description: "Seasons for one competition" })
  seasons(@Param("id", new ParseUUIDPipe()) id: string) {
    return this.competitions.seasons(id);
  }
}
