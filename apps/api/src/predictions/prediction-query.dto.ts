import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsDateString, IsIn, IsOptional, IsString, IsUUID, MaxLength } from "class-validator";
import { PaginationQueryDto } from "../common/pagination.dto.js";

const STATUSES = ["ACTIVE", "SUPERSEDED", "INVALIDATED"] as const;
const TIMINGS = ["ON_TIME", "LATE"] as const;

export class PredictionQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  competitionId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  to?: string;

  @ApiPropertyOptional({ description: "Deployed model name, for example xgboost_c or elo" })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  model?: string;

  @ApiPropertyOptional({ enum: STATUSES })
  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number];

  @ApiPropertyOptional({ enum: TIMINGS })
  @IsOptional()
  @IsIn(TIMINGS)
  timing?: (typeof TIMINGS)[number];

  @ApiPropertyOptional({ description: "Lead-time policy name, for example lead-24h" })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  policy?: string;
}

export class UpcomingQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  competitionId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  to?: string;
}

export class EvaluationQueryDto {
  @ApiPropertyOptional({ default: "lead-24h" })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  policy?: string;
}
