-- Historical import checkpoints.
-- Adds resume state for bulk ingestion. Existing rows are not modified.

CREATE TYPE "HistoricalImportStatus" AS ENUM ('PENDING', 'RUNNING', 'PARTIAL', 'COMPLETED', 'FAILED');

CREATE TYPE "HistoricalImportCategory" AS ENUM ('MATCHES', 'MATCH_STATISTICS', 'TEAM_STATISTICS', 'ODDS', 'PLAYER_STATISTICS');

CREATE TABLE "HistoricalImportCheckpoint" (
    "id" UUID NOT NULL,
    "dataSourceId" UUID NOT NULL,
    "competitionExternalId" TEXT NOT NULL,
    "competitionName" TEXT NOT NULL,
    "competitionCountry" TEXT NOT NULL,
    "seasonExternalId" TEXT NOT NULL,
    "seasonName" TEXT NOT NULL,
    "category" "HistoricalImportCategory" NOT NULL,
    "configFingerprint" TEXT NOT NULL,
    "status" "HistoricalImportStatus" NOT NULL,
    "pagesExpected" INTEGER,
    "pagesCompleted" INTEGER NOT NULL DEFAULT 0,
    "recordsPersisted" INTEGER NOT NULL DEFAULT 0,
    "providerTotalResults" INTEGER,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "startedAt" TIMESTAMPTZ(6),
    "completedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,
    "summary" JSONB,

    CONSTRAINT "HistoricalImportCheckpoint_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "HistoricalImportAttempt" (
    "id" UUID NOT NULL,
    "checkpointId" UUID NOT NULL,
    "status" "HistoricalImportStatus" NOT NULL,
    "startedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(6),
    "pagesFetched" INTEGER NOT NULL DEFAULT 0,
    "recordsPersisted" INTEGER NOT NULL DEFAULT 0,
    "errorMessage" TEXT,
    "summary" JSONB,

    CONSTRAINT "HistoricalImportAttempt_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "HistoricalImportCheckpoint_scope_key"
  ON "HistoricalImportCheckpoint"("dataSourceId", "competitionExternalId", "seasonExternalId", "category", "configFingerprint");

CREATE INDEX "HistoricalImportCheckpoint_dataSourceId_status_idx"
  ON "HistoricalImportCheckpoint"("dataSourceId", "status");

CREATE INDEX "HistoricalImportCheckpoint_competitionName_seasonName_idx"
  ON "HistoricalImportCheckpoint"("competitionName", "seasonName");

CREATE INDEX "HistoricalImportAttempt_checkpointId_startedAt_idx"
  ON "HistoricalImportAttempt"("checkpointId", "startedAt");

ALTER TABLE "HistoricalImportCheckpoint"
  ADD CONSTRAINT "HistoricalImportCheckpoint_dataSourceId_fkey"
  FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "HistoricalImportAttempt"
  ADD CONSTRAINT "HistoricalImportAttempt_checkpointId_fkey"
  FOREIGN KEY ("checkpointId") REFERENCES "HistoricalImportCheckpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;
