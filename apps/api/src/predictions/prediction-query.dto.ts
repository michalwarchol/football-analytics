import { ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, MaxLength, Min } from "class-validator";
import { PaginationQueryDto } from "../common/pagination.dto.js";
import { FIXTURE_PAGE_SIZES } from "./fixture-groups.js";

const VIEWS = ["upcoming", "results", "all"] as const;
const SORTS = ["kickoff_asc", "kickoff_desc", "created_desc", "competition"] as const;
const ROLES = ["PRIMARY", "SHADOW"] as const;
const MATCH_STATUSES = ["SCHEDULED", "LIVE", "FINISHED", "POSTPONED", "CANCELLED", "ABANDONED", "UNKNOWN"] as const;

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

export class FixtureGroupQueryDto {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ default: 20, enum: FIXTURE_PAGE_SIZES })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn([...FIXTURE_PAGE_SIZES])
  pageSize = 20;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  competitionId?: string;

  @ApiPropertyOptional({ description: "YYYY-MM-DD is a Europe/Warsaw day. A timestamp is an exact instant." })
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional({ description: "YYYY-MM-DD includes that Europe/Warsaw day. A timestamp is inclusive." })
  @IsOptional()
  @IsDateString()
  to?: string;

  @ApiPropertyOptional({ description: "Deployed model name, for example xgboost_c or elo" })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  model?: string;

  @ApiPropertyOptional({ description: "Deployed model version, for example 1.1.0" })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  modelVersion?: string;

  @ApiPropertyOptional({ enum: ROLES })
  @IsOptional()
  @IsIn(ROLES)
  role?: (typeof ROLES)[number];

  @ApiPropertyOptional({ enum: STATUSES })
  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number];

  @ApiPropertyOptional({ enum: TIMINGS })
  @IsOptional()
  @IsIn(TIMINGS)
  timing?: (typeof TIMINGS)[number];

  @ApiPropertyOptional({ description: "Lead-time policy name, for example manual-daily-v1" })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  policy?: string;

  @ApiPropertyOptional({ enum: MATCH_STATUSES })
  @IsOptional()
  @IsIn(MATCH_STATUSES)
  matchStatus?: (typeof MATCH_STATUSES)[number];

  @ApiPropertyOptional({ enum: VIEWS, default: "all" })
  @IsOptional()
  @IsIn(VIEWS)
  view?: (typeof VIEWS)[number];

  @ApiPropertyOptional({ enum: SORTS })
  @IsOptional()
  @IsIn(SORTS)
  sort?: (typeof SORTS)[number];
}

export class EvaluationQueryDto {
  @ApiPropertyOptional({
    default: "lead-24h",
    description: "Defaults to lead-24h. The dashboard fixture list uses manual-daily-v1 unless a policy query is set.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  policy?: string;
}
