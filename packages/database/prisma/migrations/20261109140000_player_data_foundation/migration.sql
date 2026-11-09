CREATE TYPE "PlayerMembershipKind" AS ENUM ('CONTRACT', 'LOAN', 'UNKNOWN');
CREATE TYPE "PlayerResolutionStatus" AS ENUM ('MAPPED', 'UNRESOLVED', 'AMBIGUOUS');
CREATE TYPE "PlayerSnapshotProvenance" AS ENUM (
  'VERIFIED_HISTORICAL_SNAPSHOT',
  'RECONSTRUCTED_HISTORICAL_SNAPSHOT',
  'CURRENT_OBSERVATION',
  'UNKNOWN_PROVENANCE'
);
CREATE TYPE "LineupRole" AS ENUM ('STARTER', 'BENCH', 'UNKNOWN');
CREATE TYPE "LineupClassification" AS ENUM (
  'CONFIRMED_LINEUP',
  'HISTORICAL_LINEUP',
  'PREDICTED_LINEUP',
  'UNKNOWN_LINEUP'
);
CREATE TYPE "AvailabilityEvidence" AS ENUM ('PROVIDER_STATUS', 'UNKNOWN');

ALTER TYPE "HistoricalImportCategory" ADD VALUE 'MATCH_LINEUPS';

ALTER TABLE "PlayerMatchStatistics"
  ADD COLUMN "yellowCards" INTEGER,
  ADD COLUMN "redCards" INTEGER,
  ADD COLUMN "lineupRole" "LineupRole",
  ADD COLUMN "lineupClassification" "LineupClassification",
  ADD COLUMN "substitutedInMinute" INTEGER,
  ADD COLUMN "substitutedOutMinute" INTEGER,
  ADD COLUMN "lineupPublishedAt" TIMESTAMPTZ(6),
  ADD COLUMN "lineupFirstObservedAt" TIMESTAMPTZ(6);

ALTER TABLE "PlayerMatchStatistics" ADD CONSTRAINT "PlayerMatchStatistics_lineup_values_check" CHECK (
  ("yellowCards" IS NULL OR "yellowCards" >= 0)
  AND ("redCards" IS NULL OR "redCards" >= 0)
  AND ("substitutedInMinute" IS NULL OR "substitutedInMinute" >= 0)
  AND ("substitutedOutMinute" IS NULL OR "substitutedOutMinute" >= 0)
);

ALTER TABLE "PlayerAvailability"
  ADD COLUMN "providerStatus" TEXT,
  ADD COLUMN "publishedAt" TIMESTAMPTZ(6),
  ADD COLUMN "evidence" "AvailabilityEvidence" NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN "sourceEndpoint" TEXT;

CREATE TABLE "PlayerTeamMembership" (
  "id" UUID NOT NULL,
  "playerId" UUID NOT NULL,
  "teamId" UUID,
  "seasonId" UUID NOT NULL,
  "dataSourceId" UUID NOT NULL,
  "membershipKind" "PlayerMembershipKind" NOT NULL,
  "resolutionStatus" "PlayerResolutionStatus" NOT NULL,
  "externalTeamId" TEXT NOT NULL,
  "observedTeamName" TEXT,
  "validFrom" TIMESTAMPTZ(6),
  "validTo" TIMESTAMPTZ(6),
  "boundariesKnown" BOOLEAN NOT NULL,
  "firstObservedAt" TIMESTAMPTZ(6) NOT NULL,
  "fetchedAt" TIMESTAMPTZ(6) NOT NULL,
  "publishedAt" TIMESTAMPTZ(6),
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlayerTeamMembership_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PlayerSeasonStatistics" (
  "id" UUID NOT NULL,
  "playerId" UUID NOT NULL,
  "seasonId" UUID NOT NULL,
  "teamId" UUID,
  "dataSourceId" UUID NOT NULL,
  "teamKey" TEXT NOT NULL,
  "appearances" INTEGER,
  "starts" INTEGER,
  "minutesPlayed" INTEGER,
  "minutesHome" INTEGER,
  "minutesAway" INTEGER,
  "substitutionsOn" INTEGER,
  "substitutionsOff" INTEGER,
  "goals" INTEGER,
  "assists" INTEGER,
  "expectedGoals" DECIMAL(8, 4),
  "expectedAssists" DECIMAL(8, 4),
  "shots" INTEGER,
  "shotsOnTarget" INTEGER,
  "keyPasses" INTEGER,
  "tackles" INTEGER,
  "interceptions" INTEGER,
  "blocks" INTEGER,
  "clearances" INTEGER,
  "yellowCards" INTEGER,
  "redCards" INTEGER,
  "goalsConceded" INTEGER,
  "cleanSheets" INTEGER,
  "saves" INTEGER,
  "savePercentage" DECIMAL(8, 4),
  "goalsPrevented" DECIMAL(8, 4),
  "lastMatchAt" TIMESTAMPTZ(6),
  "additionalMetrics" JSONB,
  "provenance" "PlayerSnapshotProvenance" NOT NULL,
  "sourceEndpoint" TEXT NOT NULL,
  "publishedAt" TIMESTAMPTZ(6),
  "fetchedAt" TIMESTAMPTZ(6) NOT NULL,
  "firstObservedAt" TIMESTAMPTZ(6) NOT NULL,
  "rawChecksum" TEXT NOT NULL,
  "normalizedFingerprint" TEXT NOT NULL,
  "importRunId" UUID,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlayerSeasonStatistics_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PlayerStatisticsSnapshot" (
  "id" UUID NOT NULL,
  "playerId" UUID NOT NULL,
  "seasonId" UUID NOT NULL,
  "dataSourceId" UUID NOT NULL,
  "teamKey" TEXT NOT NULL,
  "asOf" TIMESTAMPTZ(6),
  "cutoffKey" TEXT NOT NULL DEFAULT '',
  "publishedAt" TIMESTAMPTZ(6),
  "fetchedAt" TIMESTAMPTZ(6) NOT NULL,
  "firstObservedAt" TIMESTAMPTZ(6) NOT NULL,
  "provenance" "PlayerSnapshotProvenance" NOT NULL,
  "sourceEndpoint" TEXT NOT NULL,
  "statistics" JSONB NOT NULL,
  "rawChecksum" TEXT NOT NULL,
  "normalizedFingerprint" TEXT NOT NULL,
  "importRunId" UUID,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlayerStatisticsSnapshot_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PlayerDataObservation" (
  "id" UUID NOT NULL,
  "dataSourceId" UUID NOT NULL,
  "playerId" UUID,
  "externalPlayerId" TEXT NOT NULL,
  "seasonExternalId" TEXT NOT NULL,
  "endpoint" TEXT NOT NULL,
  "requestParameters" JSONB NOT NULL,
  "fetchedAt" TIMESTAMPTZ(6) NOT NULL,
  "firstObservedAt" TIMESTAMPTZ(6) NOT NULL,
  "publishedAt" TIMESTAMPTZ(6),
  "requestedCutoff" TIMESTAMPTZ(6),
  "rawChecksum" TEXT NOT NULL,
  "normalizedFingerprint" TEXT NOT NULL,
  "importRunId" UUID,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlayerDataObservation_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PlayerIdentityReview" (
  "id" UUID NOT NULL,
  "dataSourceId" UUID NOT NULL,
  "externalPlayerId" TEXT NOT NULL,
  "observedName" TEXT NOT NULL,
  "candidatePlayerId" UUID,
  "status" "PlayerResolutionStatus" NOT NULL,
  "reason" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "PlayerIdentityReview_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PlayerTeamMembership_identity" ON "PlayerTeamMembership"("playerId", "seasonId", "dataSourceId", "externalTeamId", "membershipKind");
CREATE INDEX "PlayerTeamMembership_teamId_idx" ON "PlayerTeamMembership"("teamId");
CREATE INDEX "PlayerTeamMembership_resolutionStatus_idx" ON "PlayerTeamMembership"("resolutionStatus");
CREATE INDEX "PlayerTeamMembership_seasonId_idx" ON "PlayerTeamMembership"("seasonId");

CREATE UNIQUE INDEX "PlayerSeasonStatistics_observation" ON "PlayerSeasonStatistics"("playerId", "seasonId", "dataSourceId", "teamKey", "normalizedFingerprint");
CREATE INDEX "PlayerSeasonStatistics_seasonId_provenance_idx" ON "PlayerSeasonStatistics"("seasonId", "provenance");
CREATE INDEX "PlayerSeasonStatistics_playerId_firstObservedAt_idx" ON "PlayerSeasonStatistics"("playerId", "firstObservedAt");

CREATE UNIQUE INDEX "PlayerStatisticsSnapshot_observation" ON "PlayerStatisticsSnapshot"("playerId", "seasonId", "dataSourceId", "teamKey", "provenance", "cutoffKey", "normalizedFingerprint");
CREATE INDEX "PlayerStatisticsSnapshot_playerId_asOf_idx" ON "PlayerStatisticsSnapshot"("playerId", "asOf");
CREATE INDEX "PlayerStatisticsSnapshot_provenance_idx" ON "PlayerStatisticsSnapshot"("provenance");

CREATE UNIQUE INDEX "PlayerDataObservation_dedupe" ON "PlayerDataObservation"("dataSourceId", "endpoint", "externalPlayerId", "seasonExternalId", "rawChecksum");
CREATE INDEX "PlayerDataObservation_externalPlayerId_idx" ON "PlayerDataObservation"("externalPlayerId");
CREATE INDEX "PlayerDataObservation_firstObservedAt_idx" ON "PlayerDataObservation"("firstObservedAt");

CREATE UNIQUE INDEX "PlayerIdentityReview_reason" ON "PlayerIdentityReview"("dataSourceId", "externalPlayerId", "reason");
CREATE INDEX "PlayerIdentityReview_status_idx" ON "PlayerIdentityReview"("status");

ALTER TABLE "PlayerTeamMembership" ADD CONSTRAINT "PlayerTeamMembership_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlayerTeamMembership" ADD CONSTRAINT "PlayerTeamMembership_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlayerTeamMembership" ADD CONSTRAINT "PlayerTeamMembership_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "Season"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlayerTeamMembership" ADD CONSTRAINT "PlayerTeamMembership_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PlayerSeasonStatistics" ADD CONSTRAINT "PlayerSeasonStatistics_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlayerSeasonStatistics" ADD CONSTRAINT "PlayerSeasonStatistics_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "Season"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlayerSeasonStatistics" ADD CONSTRAINT "PlayerSeasonStatistics_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PlayerStatisticsSnapshot" ADD CONSTRAINT "PlayerStatisticsSnapshot_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlayerStatisticsSnapshot" ADD CONSTRAINT "PlayerStatisticsSnapshot_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "Season"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlayerStatisticsSnapshot" ADD CONSTRAINT "PlayerStatisticsSnapshot_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PlayerDataObservation" ADD CONSTRAINT "PlayerDataObservation_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlayerDataObservation" ADD CONSTRAINT "PlayerDataObservation_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlayerDataObservation" ADD CONSTRAINT "PlayerDataObservation_importRunId_fkey" FOREIGN KEY ("importRunId") REFERENCES "DataIngestionRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PlayerIdentityReview" ADD CONSTRAINT "PlayerIdentityReview_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlayerIdentityReview" ADD CONSTRAINT "PlayerIdentityReview_candidatePlayerId_fkey" FOREIGN KEY ("candidatePlayerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PlayerSeasonStatistics" ADD CONSTRAINT "PlayerSeasonStatistics_values_check" CHECK (
  ("appearances" IS NULL OR "appearances" >= 0)
  AND ("starts" IS NULL OR "starts" >= 0)
  AND ("minutesPlayed" IS NULL OR "minutesPlayed" >= 0)
  AND ("minutesHome" IS NULL OR "minutesHome" >= 0)
  AND ("minutesAway" IS NULL OR "minutesAway" >= 0)
  AND ("substitutionsOn" IS NULL OR "substitutionsOn" >= 0)
  AND ("substitutionsOff" IS NULL OR "substitutionsOff" >= 0)
  AND ("goals" IS NULL OR "goals" >= 0)
  AND ("assists" IS NULL OR "assists" >= 0)
  AND ("expectedGoals" IS NULL OR "expectedGoals" >= 0)
  AND ("expectedAssists" IS NULL OR "expectedAssists" >= 0)
  AND ("shots" IS NULL OR "shots" >= 0)
  AND ("shotsOnTarget" IS NULL OR "shotsOnTarget" >= 0)
  AND ("keyPasses" IS NULL OR "keyPasses" >= 0)
  AND ("tackles" IS NULL OR "tackles" >= 0)
  AND ("interceptions" IS NULL OR "interceptions" >= 0)
  AND ("blocks" IS NULL OR "blocks" >= 0)
  AND ("clearances" IS NULL OR "clearances" >= 0)
  AND ("yellowCards" IS NULL OR "yellowCards" >= 0)
  AND ("redCards" IS NULL OR "redCards" >= 0)
  AND ("goalsConceded" IS NULL OR "goalsConceded" >= 0)
  AND ("cleanSheets" IS NULL OR "cleanSheets" >= 0)
  AND ("saves" IS NULL OR "saves" >= 0)
  AND ("savePercentage" IS NULL OR ("savePercentage" >= 0 AND "savePercentage" <= 100))
);

ALTER TABLE "PlayerTeamMembership" ADD CONSTRAINT "PlayerTeamMembership_boundaries_check" CHECK (
  ("boundariesKnown" = false AND "validFrom" IS NULL AND "validTo" IS NULL)
  OR ("boundariesKnown" = true AND "validFrom" IS NOT NULL AND ("validTo" IS NULL OR "validTo" >= "validFrom"))
);
