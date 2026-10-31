-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "CompetitionType" AS ENUM ('LEAGUE', 'CUP', 'INTERNATIONAL', 'OTHER');

-- CreateEnum
CREATE TYPE "KickoffPrecision" AS ENUM ('INSTANT', 'DATE_ONLY', 'CLOCK_WITHOUT_ZONE');

-- CreateEnum
CREATE TYPE "MatchStatus" AS ENUM ('SCHEDULED', 'LIVE', 'FINISHED', 'POSTPONED', 'CANCELLED', 'ABANDONED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "AvailabilityStatus" AS ENUM ('AVAILABLE', 'INJURED', 'SUSPENDED', 'DOUBTFUL', 'INELIGIBLE', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "ProviderEntityType" AS ENUM ('COMPETITION', 'SEASON', 'TEAM', 'PLAYER', 'MATCH');

-- CreateEnum
CREATE TYPE "IngestionStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'PARTIAL');

-- CreateTable
CREATE TABLE "DataSource" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "DataSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Competition" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "type" "CompetitionType" NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "Competition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Season" (
    "id" UUID NOT NULL,
    "competitionId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "startDate" TIMESTAMPTZ(6),
    "endDate" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "Season_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Team" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "shortName" TEXT,
    "country" TEXT,
    "foundedYear" INTEGER,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "Team_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Player" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "dateOfBirth" DATE,
    "nationality" TEXT,
    "position" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "Player_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Match" (
    "id" UUID NOT NULL,
    "seasonId" UUID NOT NULL,
    "homeTeamId" UUID NOT NULL,
    "awayTeamId" UUID NOT NULL,
    "kickoffTime" TIMESTAMPTZ(6) NOT NULL,
    "kickoffPrecision" "KickoffPrecision" NOT NULL,
    "status" "MatchStatus" NOT NULL,
    "homeGoals" INTEGER,
    "awayGoals" INTEGER,
    "venue" TEXT,
    "round" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "Match_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchStatistics" (
    "id" UUID NOT NULL,
    "matchId" UUID NOT NULL,
    "teamId" UUID NOT NULL,
    "possession" DECIMAL(5,2),
    "shots" INTEGER,
    "shotsOnTarget" INTEGER,
    "corners" INTEGER,
    "fouls" INTEGER,
    "yellowCards" INTEGER,
    "redCards" INTEGER,
    "xG" DECIMAL(8,4),
    "xGA" DECIMAL(8,4),
    "additionalMetrics" JSONB,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "MatchStatistics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlayerMatchStatistics" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "matchId" UUID NOT NULL,
    "teamId" UUID NOT NULL,
    "minutesPlayed" INTEGER,
    "goals" INTEGER,
    "assists" INTEGER,
    "shots" INTEGER,
    "expectedGoals" DECIMAL(8,4),
    "expectedAssists" DECIMAL(8,4),
    "additionalMetrics" JSONB,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "PlayerMatchStatistics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamStatisticsSnapshot" (
    "id" UUID NOT NULL,
    "teamId" UUID NOT NULL,
    "seasonId" UUID NOT NULL,
    "asOf" TIMESTAMPTZ(6) NOT NULL,
    "dataSourceId" UUID NOT NULL,
    "statistics" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TeamStatisticsSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OddsSnapshot" (
    "id" UUID NOT NULL,
    "matchId" UUID NOT NULL,
    "bookmaker" TEXT NOT NULL,
    "market" TEXT NOT NULL,
    "selection" TEXT NOT NULL,
    "decimalOdds" DECIMAL(10,4) NOT NULL,
    "capturedAt" TIMESTAMPTZ(6) NOT NULL,
    "timingKnown" BOOLEAN NOT NULL,
    "dataSourceId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OddsSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlayerAvailability" (
    "id" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "teamId" UUID NOT NULL,
    "status" "AvailabilityStatus" NOT NULL,
    "reason" TEXT,
    "effectiveFrom" TIMESTAMPTZ(6) NOT NULL,
    "effectiveTo" TIMESTAMPTZ(6),
    "observedAt" TIMESTAMPTZ(6) NOT NULL,
    "dataSourceId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlayerAvailability_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderEntityMapping" (
    "id" UUID NOT NULL,
    "dataSourceId" UUID NOT NULL,
    "entityType" "ProviderEntityType" NOT NULL,
    "externalId" TEXT NOT NULL,
    "competitionId" UUID,
    "seasonId" UUID,
    "teamId" UUID,
    "playerId" UUID,
    "matchId" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ProviderEntityMapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RawProviderRecord" (
    "id" UUID NOT NULL,
    "dataSourceId" UUID NOT NULL,
    "entityType" "ProviderEntityType" NOT NULL,
    "externalId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "fetchedAt" TIMESTAMPTZ(6) NOT NULL,
    "sourceUpdatedAt" TIMESTAMPTZ(6),
    "checksum" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RawProviderRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DataIngestionRun" (
    "id" UUID NOT NULL,
    "dataSourceId" UUID NOT NULL,
    "status" "IngestionStatus" NOT NULL,
    "startedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(6),
    "processedRecords" INTEGER NOT NULL DEFAULT 0,
    "insertedRecords" INTEGER NOT NULL DEFAULT 0,
    "updatedRecords" INTEGER NOT NULL DEFAULT 0,
    "skippedRecords" INTEGER NOT NULL DEFAULT 0,
    "failedRecords" INTEGER NOT NULL DEFAULT 0,
    "errorMessage" TEXT,
    "summary" JSONB,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "DataIngestionRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DataSource_identifier_key" ON "DataSource"("identifier");

-- CreateIndex
CREATE INDEX "DataSource_identifier_idx" ON "DataSource"("identifier");

-- CreateIndex
CREATE INDEX "Competition_country_idx" ON "Competition"("country");

-- CreateIndex
CREATE UNIQUE INDEX "Competition_name_country_type_key" ON "Competition"("name", "country", "type");

-- CreateIndex
CREATE INDEX "Season_competitionId_idx" ON "Season"("competitionId");

-- CreateIndex
CREATE UNIQUE INDEX "Season_competitionId_name_key" ON "Season"("competitionId", "name");

-- CreateIndex
CREATE INDEX "Team_name_idx" ON "Team"("name");

-- CreateIndex
CREATE INDEX "Team_country_idx" ON "Team"("country");

-- CreateIndex
CREATE INDEX "Player_name_idx" ON "Player"("name");

-- CreateIndex
CREATE INDEX "Match_seasonId_idx" ON "Match"("seasonId");

-- CreateIndex
CREATE INDEX "Match_kickoffTime_idx" ON "Match"("kickoffTime");

-- CreateIndex
CREATE INDEX "Match_status_idx" ON "Match"("status");

-- CreateIndex
CREATE INDEX "Match_homeTeamId_idx" ON "Match"("homeTeamId");

-- CreateIndex
CREATE INDEX "Match_awayTeamId_idx" ON "Match"("awayTeamId");

-- CreateIndex
CREATE UNIQUE INDEX "Match_seasonId_homeTeamId_awayTeamId_kickoffTime_key" ON "Match"("seasonId", "homeTeamId", "awayTeamId", "kickoffTime");

-- CreateIndex
CREATE INDEX "MatchStatistics_teamId_idx" ON "MatchStatistics"("teamId");

-- CreateIndex
CREATE UNIQUE INDEX "MatchStatistics_matchId_teamId_key" ON "MatchStatistics"("matchId", "teamId");

-- CreateIndex
CREATE INDEX "PlayerMatchStatistics_matchId_idx" ON "PlayerMatchStatistics"("matchId");

-- CreateIndex
CREATE INDEX "PlayerMatchStatistics_teamId_idx" ON "PlayerMatchStatistics"("teamId");

-- CreateIndex
CREATE UNIQUE INDEX "PlayerMatchStatistics_playerId_matchId_key" ON "PlayerMatchStatistics"("playerId", "matchId");

-- CreateIndex
CREATE INDEX "TeamStatisticsSnapshot_teamId_asOf_idx" ON "TeamStatisticsSnapshot"("teamId", "asOf");

-- CreateIndex
CREATE INDEX "TeamStatisticsSnapshot_seasonId_idx" ON "TeamStatisticsSnapshot"("seasonId");

-- CreateIndex
CREATE UNIQUE INDEX "TeamStatisticsSnapshot_teamId_seasonId_dataSourceId_asOf_key" ON "TeamStatisticsSnapshot"("teamId", "seasonId", "dataSourceId", "asOf");

-- CreateIndex
CREATE INDEX "OddsSnapshot_matchId_capturedAt_idx" ON "OddsSnapshot"("matchId", "capturedAt");

-- CreateIndex
CREATE INDEX "OddsSnapshot_market_selection_idx" ON "OddsSnapshot"("market", "selection");

-- CreateIndex
CREATE UNIQUE INDEX "OddsSnapshot_matchId_dataSourceId_bookmaker_market_selectio_key" ON "OddsSnapshot"("matchId", "dataSourceId", "bookmaker", "market", "selection", "capturedAt");

-- CreateIndex
CREATE INDEX "PlayerAvailability_playerId_observedAt_idx" ON "PlayerAvailability"("playerId", "observedAt");

-- CreateIndex
CREATE INDEX "PlayerAvailability_teamId_effectiveFrom_idx" ON "PlayerAvailability"("teamId", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "PlayerAvailability_playerId_teamId_dataSourceId_status_effe_key" ON "PlayerAvailability"("playerId", "teamId", "dataSourceId", "status", "effectiveFrom", "observedAt");

-- CreateIndex
CREATE INDEX "ProviderEntityMapping_entityType_externalId_idx" ON "ProviderEntityMapping"("entityType", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderEntityMapping_dataSourceId_entityType_externalId_key" ON "ProviderEntityMapping"("dataSourceId", "entityType", "externalId");

-- CreateIndex
CREATE INDEX "RawProviderRecord_dataSourceId_entityType_externalId_idx" ON "RawProviderRecord"("dataSourceId", "entityType", "externalId");

-- CreateIndex
CREATE INDEX "RawProviderRecord_fetchedAt_idx" ON "RawProviderRecord"("fetchedAt");

-- CreateIndex
CREATE UNIQUE INDEX "RawProviderRecord_dataSourceId_entityType_externalId_checks_key" ON "RawProviderRecord"("dataSourceId", "entityType", "externalId", "checksum");

-- CreateIndex
CREATE INDEX "DataIngestionRun_dataSourceId_startedAt_idx" ON "DataIngestionRun"("dataSourceId", "startedAt");

-- CreateIndex
CREATE INDEX "DataIngestionRun_status_idx" ON "DataIngestionRun"("status");

-- AddForeignKey
ALTER TABLE "Season" ADD CONSTRAINT "Season_competitionId_fkey" FOREIGN KEY ("competitionId") REFERENCES "Competition"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Match" ADD CONSTRAINT "Match_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "Season"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Match" ADD CONSTRAINT "Match_homeTeamId_fkey" FOREIGN KEY ("homeTeamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Match" ADD CONSTRAINT "Match_awayTeamId_fkey" FOREIGN KEY ("awayTeamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MatchStatistics" ADD CONSTRAINT "MatchStatistics_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MatchStatistics" ADD CONSTRAINT "MatchStatistics_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerMatchStatistics" ADD CONSTRAINT "PlayerMatchStatistics_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerMatchStatistics" ADD CONSTRAINT "PlayerMatchStatistics_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerMatchStatistics" ADD CONSTRAINT "PlayerMatchStatistics_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamStatisticsSnapshot" ADD CONSTRAINT "TeamStatisticsSnapshot_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamStatisticsSnapshot" ADD CONSTRAINT "TeamStatisticsSnapshot_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "Season"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamStatisticsSnapshot" ADD CONSTRAINT "TeamStatisticsSnapshot_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OddsSnapshot" ADD CONSTRAINT "OddsSnapshot_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OddsSnapshot" ADD CONSTRAINT "OddsSnapshot_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerAvailability" ADD CONSTRAINT "PlayerAvailability_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerAvailability" ADD CONSTRAINT "PlayerAvailability_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerAvailability" ADD CONSTRAINT "PlayerAvailability_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderEntityMapping" ADD CONSTRAINT "ProviderEntityMapping_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderEntityMapping" ADD CONSTRAINT "ProviderEntityMapping_competitionId_fkey" FOREIGN KEY ("competitionId") REFERENCES "Competition"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderEntityMapping" ADD CONSTRAINT "ProviderEntityMapping_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "Season"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderEntityMapping" ADD CONSTRAINT "ProviderEntityMapping_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderEntityMapping" ADD CONSTRAINT "ProviderEntityMapping_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderEntityMapping" ADD CONSTRAINT "ProviderEntityMapping_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RawProviderRecord" ADD CONSTRAINT "RawProviderRecord_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataIngestionRun" ADD CONSTRAINT "DataIngestionRun_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Application integrity checks that Prisma schema cannot express.
-- Home and away teams must be different clubs.
ALTER TABLE "Match" ADD CONSTRAINT "Match_home_away_different_check" CHECK ("homeTeamId" <> "awayTeamId");

ALTER TABLE "Match" ADD CONSTRAINT "Match_goals_non_negative_check" CHECK (
  ("homeGoals" IS NULL OR "homeGoals" >= 0)
  AND ("awayGoals" IS NULL OR "awayGoals" >= 0)
);

ALTER TABLE "MatchStatistics" ADD CONSTRAINT "MatchStatistics_values_check" CHECK (
  ("possession" IS NULL OR ("possession" >= 0 AND "possession" <= 100))
  AND ("shots" IS NULL OR "shots" >= 0)
  AND ("shotsOnTarget" IS NULL OR "shotsOnTarget" >= 0)
  AND ("corners" IS NULL OR "corners" >= 0)
  AND ("fouls" IS NULL OR "fouls" >= 0)
  AND ("yellowCards" IS NULL OR "yellowCards" >= 0)
  AND ("redCards" IS NULL OR "redCards" >= 0)
  AND ("xG" IS NULL OR "xG" >= 0)
  AND ("xGA" IS NULL OR "xGA" >= 0)
);

ALTER TABLE "PlayerMatchStatistics" ADD CONSTRAINT "PlayerMatchStatistics_values_check" CHECK (
  ("minutesPlayed" IS NULL OR "minutesPlayed" >= 0)
  AND ("goals" IS NULL OR "goals" >= 0)
  AND ("assists" IS NULL OR "assists" >= 0)
  AND ("shots" IS NULL OR "shots" >= 0)
  AND ("expectedGoals" IS NULL OR "expectedGoals" >= 0)
  AND ("expectedAssists" IS NULL OR "expectedAssists" >= 0)
);

-- Decimal odds at or below 1.0 are not usable prices.
ALTER TABLE "OddsSnapshot" ADD CONSTRAINT "OddsSnapshot_decimal_odds_check" CHECK ("decimalOdds" > 1);

-- A provider mapping points at exactly one internal entity.
ALTER TABLE "ProviderEntityMapping" ADD CONSTRAINT "ProviderEntityMapping_one_target_check" CHECK (
  (
    (CASE WHEN "competitionId" IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN "seasonId" IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN "teamId" IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN "playerId" IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN "matchId" IS NOT NULL THEN 1 ELSE 0 END)
  ) = 1
);
