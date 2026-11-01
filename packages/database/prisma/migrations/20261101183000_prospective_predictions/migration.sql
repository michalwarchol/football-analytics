-- Prospective observations, frozen model versions, and an immutable prediction ledger.
-- Existing match, feature, and historical model rows are not rewritten.

CREATE TYPE "PredictionTiming" AS ENUM ('ON_TIME', 'LATE');

CREATE TYPE "PredictionRecordStatus" AS ENUM ('ACTIVE', 'SUPERSEDED', 'INVALIDATED');

CREATE TYPE "FreshnessStatus" AS ENUM ('FRESH', 'STALE', 'MISSING', 'UNVERIFIED', 'BLOCKED');

CREATE TABLE "MatchObservation" (
  "id" UUID NOT NULL,
  "matchId" UUID NOT NULL,
  "dataSourceId" UUID NOT NULL,
  "eventTime" TIMESTAMPTZ(6) NOT NULL,
  "publishedAt" TIMESTAMPTZ(6),
  "fetchedAt" TIMESTAMPTZ(6) NOT NULL,
  "firstObservedAt" TIMESTAMPTZ(6) NOT NULL,
  "status" "MatchStatus" NOT NULL,
  "homeGoals" INTEGER,
  "awayGoals" INTEGER,
  "scoreSemantics" "ScoreSemantics",
  "kickoffPrecision" "KickoffPrecision" NOT NULL,
  "stateFingerprint" TEXT NOT NULL,
  "rawChecksum" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MatchObservation_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DeployedModel" (
  "id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "artifactFingerprint" TEXT NOT NULL,
  "featureSchemaVersion" TEXT NOT NULL,
  "datasetVariant" TEXT NOT NULL,
  "trainingPeriod" JSONB NOT NULL,
  "hyperparameters" JSONB NOT NULL,
  "artifactRelativePath" TEXT NOT NULL,
  "sourceArtifactFingerprint" TEXT NOT NULL,
  "frozenAt" TIMESTAMPTZ(6) NOT NULL,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DeployedModel_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ProspectivePrediction" (
  "id" UUID NOT NULL,
  "matchId" UUID NOT NULL,
  "deployedModelId" UUID NOT NULL,
  "origin" TEXT NOT NULL DEFAULT 'PROSPECTIVE',
  "policyName" TEXT NOT NULL,
  "leadTimeHours" DECIMAL(6, 2) NOT NULL,
  "actualLeadHours" DECIMAL(8, 3) NOT NULL,
  "scheduledKickoffTime" TIMESTAMPTZ(6) NOT NULL,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "predictionCutoff" TIMESTAMPTZ(6) NOT NULL,
  "featureSchemaVersion" TEXT NOT NULL,
  "featureSnapshotFingerprint" TEXT NOT NULL,
  "featureSnapshot" JSONB NOT NULL,
  "provenance" JSONB NOT NULL,
  "freshnessStatus" "FreshnessStatus" NOT NULL,
  "freshnessDetail" JSONB NOT NULL,
  "timing" "PredictionTiming" NOT NULL,
  "recordStatus" "PredictionRecordStatus" NOT NULL DEFAULT 'ACTIVE',
  "supersededById" UUID,
  "statusUpdatedAt" TIMESTAMPTZ(6),
  "homeWinProbability" DECIMAL(12, 8) NOT NULL,
  "drawProbability" DECIMAL(12, 8) NOT NULL,
  "awayWinProbability" DECIMAL(12, 8) NOT NULL,
  "warnings" JSONB NOT NULL,
  CONSTRAINT "ProspectivePrediction_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ProspectiveOutcome" (
  "id" UUID NOT NULL,
  "matchId" UUID NOT NULL,
  "status" "MatchStatus" NOT NULL,
  "homeGoals" INTEGER,
  "awayGoals" INTEGER,
  "scoreSemantics" "ScoreSemantics",
  "resultFirstObservedAt" TIMESTAMPTZ(6),
  "eligible" BOOLEAN NOT NULL,
  "exclusionReason" TEXT,
  "attachedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "ProspectiveOutcome_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MatchObservation_matchId_dataSourceId_stateFingerprint_key" ON "MatchObservation"("matchId", "dataSourceId", "stateFingerprint");
CREATE INDEX "MatchObservation_matchId_firstObservedAt_idx" ON "MatchObservation"("matchId", "firstObservedAt");
CREATE INDEX "MatchObservation_dataSourceId_fetchedAt_idx" ON "MatchObservation"("dataSourceId", "fetchedAt");

CREATE UNIQUE INDEX "DeployedModel_name_version_key" ON "DeployedModel"("name", "version");
CREATE INDEX "DeployedModel_name_idx" ON "DeployedModel"("name");

CREATE UNIQUE INDEX "ProspectivePrediction_identity" ON "ProspectivePrediction"("matchId", "deployedModelId", "policyName", "scheduledKickoffTime");
CREATE INDEX "ProspectivePrediction_matchId_idx" ON "ProspectivePrediction"("matchId");
CREATE INDEX "ProspectivePrediction_createdAt_idx" ON "ProspectivePrediction"("createdAt");
CREATE INDEX "ProspectivePrediction_recordStatus_timing_idx" ON "ProspectivePrediction"("recordStatus", "timing");
CREATE INDEX "ProspectivePrediction_policyName_idx" ON "ProspectivePrediction"("policyName");

CREATE UNIQUE INDEX "ProspectiveOutcome_matchId_key" ON "ProspectiveOutcome"("matchId");
CREATE INDEX "ProspectiveOutcome_eligible_status_idx" ON "ProspectiveOutcome"("eligible", "status");

ALTER TABLE "MatchObservation" ADD CONSTRAINT "MatchObservation_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MatchObservation" ADD CONSTRAINT "MatchObservation_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ProspectivePrediction" ADD CONSTRAINT "ProspectivePrediction_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProspectivePrediction" ADD CONSTRAINT "ProspectivePrediction_deployedModelId_fkey" FOREIGN KEY ("deployedModelId") REFERENCES "DeployedModel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProspectivePrediction" ADD CONSTRAINT "ProspectivePrediction_supersededById_fkey" FOREIGN KEY ("supersededById") REFERENCES "ProspectivePrediction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ProspectiveOutcome" ADD CONSTRAINT "ProspectiveOutcome_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ProspectivePrediction" ADD CONSTRAINT "ProspectivePrediction_origin_check" CHECK ("origin" = 'PROSPECTIVE');
ALTER TABLE "ProspectivePrediction" ADD CONSTRAINT "ProspectivePrediction_before_kickoff_check" CHECK ("createdAt" < "scheduledKickoffTime");
ALTER TABLE "ProspectivePrediction" ADD CONSTRAINT "ProspectivePrediction_probability_range_check" CHECK (
  "homeWinProbability" >= 0 AND "homeWinProbability" <= 1
  AND "drawProbability" >= 0 AND "drawProbability" <= 1
  AND "awayWinProbability" >= 0 AND "awayWinProbability" <= 1
);
ALTER TABLE "ProspectivePrediction" ADD CONSTRAINT "ProspectivePrediction_probability_sum_check" CHECK (
  ("homeWinProbability" + "drawProbability" + "awayWinProbability") > 0.9999
  AND ("homeWinProbability" + "drawProbability" + "awayWinProbability") < 1.0001
);
ALTER TABLE "ProspectivePrediction" ADD CONSTRAINT "ProspectivePrediction_on_time_check" CHECK (
  "timing" = 'LATE'
  OR "createdAt" <= "scheduledKickoffTime" - ("leadTimeHours" * INTERVAL '1 hour')
);

CREATE OR REPLACE FUNCTION prospective_prediction_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."homeWinProbability" IS DISTINCT FROM OLD."homeWinProbability"
    OR NEW."drawProbability" IS DISTINCT FROM OLD."drawProbability"
    OR NEW."awayWinProbability" IS DISTINCT FROM OLD."awayWinProbability"
    OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
    OR NEW."predictionCutoff" IS DISTINCT FROM OLD."predictionCutoff"
    OR NEW."featureSnapshotFingerprint" IS DISTINCT FROM OLD."featureSnapshotFingerprint"
    OR NEW."featureSnapshot" IS DISTINCT FROM OLD."featureSnapshot"
    OR NEW."matchId" IS DISTINCT FROM OLD."matchId"
    OR NEW."deployedModelId" IS DISTINCT FROM OLD."deployedModelId"
    OR NEW."leadTimeHours" IS DISTINCT FROM OLD."leadTimeHours"
    OR NEW."actualLeadHours" IS DISTINCT FROM OLD."actualLeadHours"
    OR NEW."scheduledKickoffTime" IS DISTINCT FROM OLD."scheduledKickoffTime"
    OR NEW."policyName" IS DISTINCT FROM OLD."policyName"
    OR NEW."timing" IS DISTINCT FROM OLD."timing"
    OR NEW."origin" IS DISTINCT FROM OLD."origin"
    OR NEW."featureSchemaVersion" IS DISTINCT FROM OLD."featureSchemaVersion"
    OR NEW."provenance" IS DISTINCT FROM OLD."provenance"
    OR NEW."freshnessStatus" IS DISTINCT FROM OLD."freshnessStatus"
    OR NEW."freshnessDetail" IS DISTINCT FROM OLD."freshnessDetail"
    OR NEW."warnings" IS DISTINCT FROM OLD."warnings"
  THEN
    RAISE EXCEPTION 'prospective prediction observations are immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER prospective_prediction_immutable
BEFORE UPDATE ON "ProspectivePrediction"
FOR EACH ROW
EXECUTE FUNCTION prospective_prediction_immutable();
