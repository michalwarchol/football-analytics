-- Cross-competition context.
-- Additive columns and a wider match identity. Existing rows are kept.
-- League fixtures receive an empty fixtureKey, so their previous identity is unchanged.

CREATE TYPE "CompetitionCategory" AS ENUM (
  'DOMESTIC_LEAGUE',
  'DOMESTIC_CUP',
  'DOMESTIC_LEAGUE_CUP',
  'EUROPEAN_CUP',
  'EUROPEAN_QUALIFICATION',
  'DOMESTIC_SUPER_CUP',
  'OTHER'
);

CREATE TYPE "ScoreSemantics" AS ENUM (
  'REGULATION',
  'AFTER_EXTRA_TIME',
  'SHOOTOUT',
  'UNKNOWN'
);

CREATE TYPE "TeamMappingReviewStatus" AS ENUM (
  'PENDING',
  'CONFLICT',
  'RESOLVED',
  'IGNORED'
);

ALTER TABLE "Competition" ADD COLUMN "category" "CompetitionCategory";

-- Existing league rows are domestic leagues. Cup rows are not inferred from the name.
UPDATE "Competition"
SET "category" = 'DOMESTIC_LEAGUE'
WHERE "type" = 'LEAGUE'
  AND "category" IS NULL;

ALTER TABLE "Match" ADD COLUMN "fixtureKey" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Match" ADD COLUMN "scoreSemantics" "ScoreSemantics";
ALTER TABLE "Match" ADD COLUMN "reportedHomeGoals" INTEGER;
ALTER TABLE "Match" ADD COLUMN "reportedAwayGoals" INTEGER;
ALTER TABLE "Match" ADD COLUMN "extraTimeMinutes" INTEGER;
ALTER TABLE "Match" ADD COLUMN "homeGoalsAfterExtraTime" INTEGER;
ALTER TABLE "Match" ADD COLUMN "awayGoalsAfterExtraTime" INTEGER;
ALTER TABLE "Match" ADD COLUMN "penaltyHomeGoals" INTEGER;
ALTER TABLE "Match" ADD COLUMN "penaltyAwayGoals" INTEGER;
ALTER TABLE "Match" ADD COLUMN "neutralVenue" BOOLEAN;
ALTER TABLE "Match" ADD COLUMN "noHomeAway" BOOLEAN;
ALTER TABLE "Match" ADD COLUMN "stage" TEXT;
ALTER TABLE "Match" ADD COLUMN "leg" INTEGER;

-- Stored league scores were regulation-time results. Cup matches are not backfilled.
UPDATE "Match" AS match
SET "scoreSemantics" = 'REGULATION'
FROM "Season" AS season
JOIN "Competition" AS competition ON competition.id = season."competitionId"
WHERE match."seasonId" = season.id
  AND competition."type" = 'LEAGUE'
  AND match."homeGoals" IS NOT NULL
  AND match."awayGoals" IS NOT NULL
  AND match."scoreSemantics" IS NULL;

ALTER TABLE "Match" ADD CONSTRAINT "Match_reported_goals_non_negative_check" CHECK (
  ("reportedHomeGoals" IS NULL OR "reportedHomeGoals" >= 0)
  AND ("reportedAwayGoals" IS NULL OR "reportedAwayGoals" >= 0)
  AND ("homeGoalsAfterExtraTime" IS NULL OR "homeGoalsAfterExtraTime" >= 0)
  AND ("awayGoalsAfterExtraTime" IS NULL OR "awayGoalsAfterExtraTime" >= 0)
  AND ("penaltyHomeGoals" IS NULL OR "penaltyHomeGoals" >= 0)
  AND ("penaltyAwayGoals" IS NULL OR "penaltyAwayGoals" >= 0)
  AND ("extraTimeMinutes" IS NULL OR "extraTimeMinutes" >= 0)
  AND ("leg" IS NULL OR "leg" > 0)
);

DROP INDEX "Match_seasonId_homeTeamId_awayTeamId_key";

CREATE UNIQUE INDEX "Match_seasonId_homeTeamId_awayTeamId_fixtureKey_key"
  ON "Match"("seasonId", "homeTeamId", "awayTeamId", "fixtureKey");

CREATE TABLE "TeamMappingReview" (
  "id" UUID NOT NULL,
  "dataSourceId" UUID NOT NULL,
  "externalId" TEXT NOT NULL,
  "observedName" TEXT NOT NULL,
  "candidateTeamId" UUID,
  "status" "TeamMappingReviewStatus" NOT NULL,
  "reason" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL,

  CONSTRAINT "TeamMappingReview_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TeamMappingReview_dataSourceId_externalId_observedName_key"
  ON "TeamMappingReview"("dataSourceId", "externalId", "observedName");

CREATE INDEX "TeamMappingReview_status_idx" ON "TeamMappingReview"("status");
CREATE INDEX "TeamMappingReview_candidateTeamId_idx" ON "TeamMappingReview"("candidateTeamId");

ALTER TABLE "TeamMappingReview"
  ADD CONSTRAINT "TeamMappingReview_dataSourceId_fkey"
  FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
