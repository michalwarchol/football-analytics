-- Historical data integrity.
-- Adds provenance, provider-scoped statistics, odds market identity, and a kickoff-independent match key.
-- Existing rows are kept. Publication timestamps that were never stored stay null.

-- CreateEnum
CREATE TYPE "TeamCategory" AS ENUM ('SENIOR', 'YOUTH', 'WOMEN', 'NATIONAL', 'OTHER');

-- CreateEnum
CREATE TYPE "HistoricalAvailability" AS ENUM ('PUBLISHED', 'UNKNOWN', 'RECONSTRUCTED');

-- CreateEnum
CREATE TYPE "MarketPeriod" AS ENUM ('FULL_TIME', 'FIRST_HALF', 'SECOND_HALF', 'EXTRA_TIME', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "RawRecordCategory" AS ENUM ('COMPETITION', 'SEASON', 'TEAM', 'PLAYER', 'MATCH', 'STATISTICS', 'ODDS', 'AVAILABILITY', 'OTHER');

-- Team.category is unknown for rows imported before a source classified the side.
ALTER TABLE "Team" ADD COLUMN "category" "TeamCategory";

-- Match identity no longer includes kickoff. Abort if that would collapse two stored fixtures.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "Match"
    GROUP BY "seasonId", "homeTeamId", "awayTeamId"
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Refusing to change match identity: at least one season already has two matches for the same home and away teams';
  END IF;
END $$;

DROP INDEX "Match_seasonId_homeTeamId_awayTeamId_kickoffTime_key";

CREATE UNIQUE INDEX "Match_seasonId_homeTeamId_awayTeamId_key"
  ON "Match"("seasonId", "homeTeamId", "awayTeamId");

-- Attribute existing match statistics to the provider that mapped the match.
ALTER TABLE "MatchStatistics" ADD COLUMN "dataSourceId" UUID;

UPDATE "MatchStatistics" AS stats
SET "dataSourceId" = mapping."dataSourceId"
FROM "ProviderEntityMapping" AS mapping
WHERE mapping."entityType" = 'MATCH'
  AND mapping."matchId" = stats."matchId"
  AND stats."dataSourceId" IS NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "MatchStatistics" WHERE "dataSourceId" IS NULL) THEN
    RAISE EXCEPTION 'Match statistics could not be attributed to a single provider mapping';
  END IF;
  IF EXISTS (
    SELECT stats."id"
    FROM "MatchStatistics" AS stats
    JOIN "ProviderEntityMapping" AS mapping
      ON mapping."matchId" = stats."matchId"
     AND mapping."entityType" = 'MATCH'
    GROUP BY stats."id"
    HAVING count(DISTINCT mapping."dataSourceId") > 1
  ) THEN
    RAISE EXCEPTION 'Match statistics have more than one provider mapping and cannot be attributed safely';
  END IF;
END $$;

ALTER TABLE "MatchStatistics" ALTER COLUMN "dataSourceId" SET NOT NULL;

ALTER TABLE "MatchStatistics"
  ADD CONSTRAINT "MatchStatistics_dataSourceId_fkey"
  FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

DROP INDEX "MatchStatistics_matchId_teamId_key";

CREATE UNIQUE INDEX "MatchStatistics_matchId_teamId_dataSourceId_key"
  ON "MatchStatistics"("matchId", "teamId", "dataSourceId");

CREATE INDEX "MatchStatistics_dataSourceId_idx" ON "MatchStatistics"("dataSourceId");

ALTER TABLE "MatchStatistics" ADD CONSTRAINT "MatchStatistics_shots_on_target_lte_shots_check" CHECK (
  "shots" IS NULL OR "shotsOnTarget" IS NULL OR "shotsOnTarget" <= "shots"
);

-- Player match statistics had no rows when this migration was written. The same attribution rule applies.
ALTER TABLE "PlayerMatchStatistics" ADD COLUMN "dataSourceId" UUID;

UPDATE "PlayerMatchStatistics" AS stats
SET "dataSourceId" = mapping."dataSourceId"
FROM "ProviderEntityMapping" AS mapping
WHERE mapping."entityType" = 'MATCH'
  AND mapping."matchId" = stats."matchId"
  AND stats."dataSourceId" IS NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "PlayerMatchStatistics" WHERE "dataSourceId" IS NULL) THEN
    RAISE EXCEPTION 'Player match statistics could not be attributed to a single provider mapping';
  END IF;
END $$;

ALTER TABLE "PlayerMatchStatistics" ALTER COLUMN "dataSourceId" SET NOT NULL;

ALTER TABLE "PlayerMatchStatistics"
  ADD CONSTRAINT "PlayerMatchStatistics_dataSourceId_fkey"
  FOREIGN KEY ("dataSourceId") REFERENCES "DataSource"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

DROP INDEX "PlayerMatchStatistics_playerId_matchId_key";

CREATE UNIQUE INDEX "PlayerMatchStatistics_playerId_matchId_dataSourceId_key"
  ON "PlayerMatchStatistics"("playerId", "matchId", "dataSourceId");

CREATE INDEX "PlayerMatchStatistics_dataSourceId_idx" ON "PlayerMatchStatistics"("dataSourceId");

CREATE OR REPLACE FUNCTION "enforce_statistics_team_participates"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "Match"
    WHERE "id" = NEW."matchId"
      AND ("homeTeamId" = NEW."teamId" OR "awayTeamId" = NEW."teamId")
  ) THEN
    RAISE EXCEPTION 'statistics team % is not a participant in match %', NEW."teamId", NEW."matchId"
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "MatchStatistics_team_participates"
  BEFORE INSERT OR UPDATE OF "matchId", "teamId" ON "MatchStatistics"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_statistics_team_participates"();

CREATE TRIGGER "PlayerMatchStatistics_team_participates"
  BEFORE INSERT OR UPDATE OF "matchId", "teamId" ON "PlayerMatchStatistics"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_statistics_team_participates"();

-- Snapshot provenance. fetchedAt is backfilled from createdAt, which is when this application stored the row.
-- publishedAt, periodStart, and periodEnd stay null. availability is UNKNOWN because publication was not recorded.
ALTER TABLE "TeamStatisticsSnapshot" ADD COLUMN "periodStart" TIMESTAMPTZ(6);
ALTER TABLE "TeamStatisticsSnapshot" ADD COLUMN "periodEnd" TIMESTAMPTZ(6);
ALTER TABLE "TeamStatisticsSnapshot" ADD COLUMN "publishedAt" TIMESTAMPTZ(6);
ALTER TABLE "TeamStatisticsSnapshot" ADD COLUMN "fetchedAt" TIMESTAMPTZ(6);
ALTER TABLE "TeamStatisticsSnapshot" ADD COLUMN "availability" "HistoricalAvailability";

UPDATE "TeamStatisticsSnapshot"
SET "fetchedAt" = "createdAt",
    "availability" = 'UNKNOWN'
WHERE "fetchedAt" IS NULL
   OR "availability" IS NULL;

ALTER TABLE "TeamStatisticsSnapshot" ALTER COLUMN "fetchedAt" SET NOT NULL;
ALTER TABLE "TeamStatisticsSnapshot" ALTER COLUMN "availability" SET NOT NULL;
ALTER TABLE "TeamStatisticsSnapshot" ALTER COLUMN "availability" SET DEFAULT 'UNKNOWN';

CREATE INDEX "TeamStatisticsSnapshot_availability_idx" ON "TeamStatisticsSnapshot"("availability");

-- Existing odds are full-time 1X2 prices. Do not relabel any other market.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "OddsSnapshot" WHERE "market" <> '1x2') THEN
    RAISE EXCEPTION 'Refusing to mark existing odds as FULL_TIME because a non-1x2 market is already stored';
  END IF;
END $$;

ALTER TABLE "OddsSnapshot" ADD COLUMN "period" "MarketPeriod";
ALTER TABLE "OddsSnapshot" ADD COLUMN "line" DECIMAL(8, 2);
ALTER TABLE "OddsSnapshot" ADD COLUMN "providerMarketId" TEXT;

UPDATE "OddsSnapshot" SET "period" = 'FULL_TIME' WHERE "period" IS NULL;

ALTER TABLE "OddsSnapshot" ALTER COLUMN "period" SET NOT NULL;

DROP INDEX "OddsSnapshot_matchId_dataSourceId_bookmaker_market_selectio_key";

-- Null lines are equal, so two full-time 1X2 prices cannot both occupy the same identity.
CREATE UNIQUE INDEX "OddsSnapshot_market_identity_key"
  ON "OddsSnapshot" (
    "matchId",
    "dataSourceId",
    "bookmaker",
    "market",
    "period",
    "selection",
    "capturedAt",
    "line"
  ) NULLS NOT DISTINCT;

DROP INDEX "OddsSnapshot_market_selection_idx";

CREATE INDEX "OddsSnapshot_market_period_selection_idx"
  ON "OddsSnapshot"("market", "period", "selection");

-- Raw categories replace the entity-type column. Existing values map onto the same names.
ALTER TABLE "RawProviderRecord" ADD COLUMN "category" "RawRecordCategory";

UPDATE "RawProviderRecord"
SET "category" = "entityType"::text::"RawRecordCategory"
WHERE "category" IS NULL;

ALTER TABLE "RawProviderRecord" ALTER COLUMN "category" SET NOT NULL;

DROP INDEX "RawProviderRecord_dataSourceId_entityType_externalId_checks_key";
DROP INDEX "RawProviderRecord_dataSourceId_entityType_externalId_idx";

ALTER TABLE "RawProviderRecord" DROP COLUMN "entityType";

CREATE UNIQUE INDEX "RawProviderRecord_payload_checksum_key"
  ON "RawProviderRecord"("dataSourceId", "category", "externalId", "checksum");

CREATE INDEX "RawProviderRecord_source_category_external_idx"
  ON "RawProviderRecord"("dataSourceId", "category", "externalId");
