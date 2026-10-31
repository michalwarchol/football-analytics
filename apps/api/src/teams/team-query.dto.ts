import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional, IsString, MaxLength } from "class-validator";
import { PaginationQueryDto } from "../common/pagination.dto.js";

export class TeamQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: "Case-insensitive team name search" })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}
