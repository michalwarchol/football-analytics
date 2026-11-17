import type { ExperimentInventory } from "../max-time-experiment/inventory.js";
import { maxTimeQueryValue } from "../max-time-experiment/format.js";
import { summarizeStatisticalChanges } from "../max-time-experiment/statistics.js";
import type { ValidationCheck, ValidationStatus } from "../max-time-experiment/types.js";
import { applySuspectedClubChanges, clubIdentifierChanges } from "./membership.js";
import { RESEARCH_STATISTIC_FIELDS, type ClubIdentifierChange, type ResearchPlayerRecord, type SeasonValidationReport } from "./schema.js";
import type { AssembledSnapshot } from "./project.js";
import type { ResearchSource } from "./sources.js";

const DECREASE_EXAMPLE_LIMIT = 20;

export function validateSeason(input: {
  source: ResearchSource;
  inventory: ExperimentInventory;
  snapshots: AssembledSnapshot[];
}): SeasonValidationReport {
  const ordered = [...input.snapshots].sort((left, right) => left.requestedCutoff.localeCompare(right.requestedCutoff));
  const clubChanges = pairwiseClubChanges(ordered);
  for (const snapshot of ordered) {
    applySuspectedClubChanges(snapshot.parsedRecords, clubChanges);
  }
  const decreasePlayerIds = new Set<string>();
  const checks = [
    requestedCutoffCheck(input),
    seasonIdentityCheck(input),
    playerIdentityCheck(ordered),
    duplicateCheck(ordered),
    negativeStatisticsCheck(ordered),
    invalidTimestampCheck(ordered),
    lastMatchAfterCutoffCheck(ordered),
    cumulativeDecreaseCheck(ordered, decreasePlayerIds),
    missingStatisticsCheck(ordered),
    clubChangeCheck(clubChanges),
    paginationCheck(ordered),
    sourceFileCheck(input.inventory, input.snapshots.flatMap((snapshot) => snapshot.problems)),
    checksumCheck(input.inventory),
    publicationCheck(),
    matchParticipationCheck(),
    datedMembershipCheck(),
    trainingEligibilityCheck(ordered),
  ];
  const comparable = ordered.flatMap((snapshot) => (snapshot.coverage === "COMPLETE" && snapshot.experimentSnapshot ? [snapshot.experimentSnapshot] : []));
  const statistical = comparable.length >= 2 ? summarizeStatisticalChanges(comparable).summary : null;
  return {
    competitionKey: input.source.competitionKey,
    seasonName: input.source.seasonName,
    providerSeasonId: input.source.providerSeasonId,
    status: rollupStatus(checks),
    provenancePromotion: {
      applied: false,
      storedProvenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
      notApplied: ["CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION", "VERIFIED_CONTEMPORANEOUS_OBSERVATION"],
      reason: "A chronological check does not prove publication time. This builder does not promote provenance.",
    },
    checks,
    clubIdentifierChanges: clubChanges,
    verifiedTransfers: [],
    cumulativeDecreasePlayerIds: [...decreasePlayerIds],
    statisticalComparison: statistical
      ? {
          playersCompared: statistical.playersCompared,
          playersWithChangedStatistics: statistical.playersWithChangedStatistics,
          playersWithUnchangedStatistics: statistical.playersWithUnchangedStatistics,
          playersExcludedForMissingValues: statistical.playersExcludedForMissingValues,
          totalFieldChanges: statistical.totalFieldChanges,
          changesByField: statistical.changesByField,
        }
      : null,
    matchLevelEvidence: "UNVERIFIED",
    publicationEvidence: "UNVERIFIED",
    trainingEligible: false,
  };
}

export function rollupStatus(checks: ValidationCheck[]): ValidationStatus {
  if (checks.some((check) => check.status === "FAIL")) {
    return "FAIL";
  }
  if (checks.some((check) => check.status === "PARTIAL" || check.status === "UNVERIFIED")) {
    return "PARTIAL";
  }
  if (checks.length > 0 && checks.every((check) => check.status === "PASS")) {
    return "PASS";
  }
  return "UNVERIFIED";
}

function pairwiseClubChanges(snapshots: AssembledSnapshot[]): ClubIdentifierChange[] {
  const changes: ClubIdentifierChange[] = [];
  for (let index = 0; index < snapshots.length; index += 1) {
    for (let laterIndex = index + 1; laterIndex < snapshots.length; laterIndex += 1) {
      const earlier = snapshots[index];
      const later = snapshots[laterIndex];
      if (!earlier || !later) {
        continue;
      }
      changes.push(
        ...clubIdentifierChanges({
          earlier: earlier.parsedRecords,
          later: later.parsedRecords,
          earlierCutoff: earlier.requestedCutoff,
          laterCutoff: later.requestedCutoff,
        }),
      );
    }
  }
  return changes;
}

function requestedCutoffCheck(input: { source: ResearchSource; inventory: ExperimentInventory; snapshots: AssembledSnapshot[] }): ValidationCheck {
  const cutoffProblems = input.inventory.problems.filter((problem) => problem.includes("cutoff or max_time"));
  if (cutoffProblems.length > 0) {
    return check("requested_cutoff", "FAIL", cutoffProblems, "A stored cutoff or max_time value does not match the research source.");
  }
  if (input.snapshots.every((snapshot) => snapshot.parsedRecords.length === 0 && snapshot.sourcePages.length === 0)) {
    return check("requested_cutoff", "UNVERIFIED", [], "No stored page was available to check the cutoff.");
  }
  const mismatches = input.snapshots.filter((snapshot) => snapshot.sourcePages.length > 0 && snapshot.maxTimeParameter !== maxTimeQueryValue(snapshot.requestedCutoff));
  if (mismatches.length > 0) {
    return check("requested_cutoff", "FAIL", mismatches.map((snapshot) => snapshot.label), "The max_time parameter does not match the requested cutoff.");
  }
  return check("requested_cutoff", "PASS", [], "Each loaded cutoff is a UTC instant and its max_time value is the matching UNIX second. fetchedAt stays separate.");
}

function seasonIdentityCheck(input: { source: ResearchSource; inventory: ExperimentInventory; snapshots: AssembledSnapshot[] }): ValidationCheck {
  const seasonProblems = input.inventory.problems.filter((problem) => problem.includes("season id"));
  const disagreements = input.snapshots.flatMap((snapshot) =>
    snapshot.parsedRecords
      .filter((record) => record.providerCompetitionId !== null && record.providerCompetitionId !== input.source.providerSeasonId)
      .map((record) => `${record.providerPlayerId}:${record.providerCompetitionId}`),
  );
  const wrongPages = input.inventory.pages.filter((page) => page.seasonId !== input.source.providerSeasonId).map((page) => page.fileName);
  if (seasonProblems.length > 0 || disagreements.length > 0 || wrongPages.length > 0) {
    return check("season_identity", "FAIL", [...seasonProblems, ...wrongPages, ...disagreements], "A page or player competition id does not match the catalogued provider season id.");
  }
  if (input.inventory.pages.length === 0) {
    return check("season_identity", "UNVERIFIED", [], "No page was available to confirm the season id.");
  }
  return check("season_identity", "PASS", [], `Every loaded page uses provider season id ${input.source.providerSeasonId}.`);
}

function playerIdentityCheck(snapshots: AssembledSnapshot[]): ValidationCheck {
  const missing = snapshots.reduce((sum, snapshot) => sum + snapshot.missingPlayerIds, 0);
  if (snapshots.every((snapshot) => snapshot.sourcePages.length === 0)) {
    return check("player_identity", "UNVERIFIED", [], "No player row was available.");
  }
  if (missing > 0) {
    return check("player_identity", "FAIL", [], `${missing} provider rows had no usable player id.`);
  }
  return check("player_identity", "PASS", [], "Every retained row has a provider player id. Rows without an id were counted and not invented.");
}

function duplicateCheck(snapshots: AssembledSnapshot[]): ValidationCheck {
  const duplicates = snapshots.flatMap((snapshot) => snapshot.duplicatePlayerIds.map((id) => `${snapshot.label}:${id}`));
  if (snapshots.every((snapshot) => snapshot.sourcePages.length === 0)) {
    return check("duplicate_player_ids", "UNVERIFIED", [], "No player row was available.");
  }
  if (duplicates.length > 0) {
    return check("duplicate_player_ids", "FAIL", duplicates, "A provider player id occurs more than once inside a snapshot. The extra row was not merged.");
  }
  return check("duplicate_player_ids", "PASS", [], "No duplicate provider player id was found inside a snapshot.");
}

function negativeStatisticsCheck(snapshots: AssembledSnapshot[]): ValidationCheck {
  const examples = snapshots.flatMap((snapshot) =>
    snapshot.parsedRecords
      .filter((record) => record.normalizationIssues.some((issue) => issue.startsWith("negative_value:")))
      .map((record) => `${snapshot.label}:${record.providerPlayerId}:${record.normalizationIssues.join(",")}`),
  );
  if (examples.length > 0) {
    return check("negative_statistics", "FAIL", examples, "A negative statistic was rejected by the existing normalizer and stored as null.");
  }
  if (snapshots.every((snapshot) => snapshot.parsedRecords.length === 0)) {
    return check("negative_statistics", "UNVERIFIED", [], "No player row was available.");
  }
  return check("negative_statistics", "PASS", [], "No negative statistic was present. Zero remains zero.");
}

function invalidTimestampCheck(snapshots: AssembledSnapshot[]): ValidationCheck {
  const examples = snapshots.flatMap((snapshot) =>
    snapshot.parsedRecords.filter((record) => record.lastMatchTimestampInvalid).map((record) => `${snapshot.label}:${record.providerPlayerId}`),
  );
  if (examples.length > 0) {
    return check("invalid_timestamps", "FAIL", examples, "A last-match timestamp was not a usable UNIX second. Zero stays an absent timestamp, not an epoch match.");
  }
  if (snapshots.every((snapshot) => snapshot.parsedRecords.length === 0)) {
    return check("invalid_timestamps", "UNVERIFIED", [], "No player row was available.");
  }
  return check("invalid_timestamps", "PASS", [], "No invalid last-match timestamp was present.");
}

function lastMatchAfterCutoffCheck(snapshots: AssembledSnapshot[]): ValidationCheck {
  const examples = snapshots.flatMap((snapshot) =>
    snapshot.parsedRecords
      .filter((record) => record.statistics.lastMatchAt !== null && Date.parse(record.statistics.lastMatchAt) > Date.parse(snapshot.requestedCutoff))
      .map((record) => `${snapshot.label}:${record.providerPlayerId}:${record.statistics.lastMatchAt}`),
  );
  const missing = snapshots.reduce((sum, snapshot) => sum + snapshot.parsedRecords.filter((record) => record.statistics.lastMatchAt === null).length, 0);
  if (examples.length > 0) {
    return check("last_match_after_cutoff", "FAIL", examples, "lastMatchAt is after the requested cutoff.");
  }
  if (snapshots.every((snapshot) => snapshot.parsedRecords.length === 0)) {
    return check("last_match_after_cutoff", "UNVERIFIED", [], "No player row was available.");
  }
  if (missing > 0) {
    return check("last_match_after_cutoff", "PARTIAL", [], `${missing} rows have no lastMatchAt, so later-match exclusion is incomplete. No stored lastMatchAt is after its cutoff.`);
  }
  return check("last_match_after_cutoff", "PASS", [], "Every stored lastMatchAt is at or before its requested cutoff.");
}

function cumulativeDecreaseCheck(snapshots: AssembledSnapshot[], decreasePlayerIds: Set<string>): ValidationCheck {
  const complete = snapshots.filter((snapshot) => snapshot.coverage === "COMPLETE");
  if (complete.length < 2) {
    return check("cumulative_decreases", "UNVERIFIED", [], "Fewer than two complete snapshots were available, so a decrease was not inferred.");
  }
  const examples: string[] = [];
  for (let index = 0; index < complete.length; index += 1) {
    for (let laterIndex = index + 1; laterIndex < complete.length; laterIndex += 1) {
      const earlier = complete[index];
      const later = complete[laterIndex];
      if (!earlier || !later) {
        continue;
      }
      for (const example of decreases(earlier, later)) {
        examples.push(example);
        const playerId = example.split(":")[0];
        if (playerId) {
          decreasePlayerIds.add(playerId);
        }
      }
    }
  }
  if (examples.length > 0) {
    return check("cumulative_decreases", "FAIL", examples, "A paired cumulative statistic decreased. The decrease was not relabeled as a correction.");
  }
  return check("cumulative_decreases", "PASS", [], "No paired cumulative statistic decreased. A missing value was not treated as zero.");
}

function decreases(earlier: AssembledSnapshot, later: AssembledSnapshot): string[] {
  const laterById = new Map(later.parsedRecords.map((record) => [record.providerPlayerId, record]));
  const examples: string[] = [];
  for (const record of earlier.parsedRecords) {
    const match = laterById.get(record.providerPlayerId);
    if (!match) {
      continue;
    }
    for (const field of RESEARCH_STATISTIC_FIELDS) {
      const before = record.statistics[field];
      const after = match.statistics[field];
      if (before !== null && after !== null && after < before) {
        examples.push(`${record.providerPlayerId}:${field}:${before}->${after}`);
      }
    }
  }
  return examples;
}

function missingStatisticsCheck(snapshots: AssembledSnapshot[]): ValidationCheck {
  const records = snapshots.flatMap((snapshot) => snapshot.parsedRecords);
  if (records.length === 0) {
    return check("missing_statistics", "UNVERIFIED", [], "No player row was available. Missing values were not filled with zero.");
  }
  let missing = 0;
  for (const record of records) {
    for (const field of RESEARCH_STATISTIC_FIELDS) {
      if (record.statistics[field] === null) {
        missing += 1;
      }
    }
    if (record.statistics.lastMatchAt === null) {
      missing += 1;
    }
  }
  if (missing > 0) {
    return check("missing_statistics", "PARTIAL", [], `${missing} statistic cells are null. Null was not replaced with zero.`, missing);
  }
  return check("missing_statistics", "PASS", [], "Every tracked statistic is present. Zero remains zero.");
}

function clubChangeCheck(changes: ClubIdentifierChange[]): ValidationCheck {
  if (changes.length === 0) {
    return check("club_identifier_changes", "PASS", [], "No paired club identifier changed. A missing club id was not called a transfer.");
  }
  return check(
    "club_identifier_changes",
    "PARTIAL",
    changes.map((change) => `${change.providerPlayerId}:${change.earlierRawClubId}->${change.laterRawClubId}:${change.classification}`),
    "Club identifiers differ between snapshots. None is a verified transfer and no transfer date was inferred.",
  );
}

function paginationCheck(snapshots: AssembledSnapshot[]): ValidationCheck {
  if (snapshots.every((snapshot) => snapshot.coverage === "NOT_LOADED")) {
    return check("pagination_consistency", "UNVERIFIED", [], "No page was loaded, so pagination was not checked.");
  }
  const incomplete = snapshots.filter((snapshot) => snapshot.coverage !== "COMPLETE");
  if (incomplete.length > 0) {
    return check(
      "pagination_consistency",
      "FAIL",
      incomplete.map((snapshot) => `${snapshot.label}:${snapshot.coverage}:missing=${snapshot.missingPages.join(",") || "none"}`),
      "Pagination is not a complete population. Incomplete pages were not published as a complete snapshot unless diagnostic inclusion was requested.",
    );
  }
  return check("pagination_consistency", "PASS", [], "Every loaded snapshot contains the pages reported by the pager and the returned row count matches the pager total.");
}

function sourceFileCheck(inventory: ExperimentInventory, projectionProblems: string[]): ValidationCheck {
  if (inventory.files.length === 0) {
    return check("source_files_present", "FAIL", [], "No experiment response file was found. No player row was invented.");
  }
  const problems = [...inventory.problems, ...projectionProblems];
  if (problems.length > 0) {
    return check("source_files_present", "FAIL", problems, "At least one stored file failed validation and was not used as a complete page.");
  }
  return check("source_files_present", "PASS", [], "Every stored experiment file passed the existing inventory checks.");
}

function checksumCheck(inventory: ExperimentInventory): ValidationCheck {
  if (inventory.files.length === 0) {
    return check("checksums", "UNVERIFIED", [], "No file was available to checksum.");
  }
  const invalid = inventory.files.filter((file) => !file.checksumValid || file.problems.some((problem) => problem.toLowerCase().includes("checksum")));
  if (invalid.length > 0) {
    return check("checksums", "FAIL", invalid.map((file) => file.fileName), "A payload checksum does not match the file. A valid checksum would still not prove historical publication.");
  }
  return check("checksums", "PASS", [], "Every payload checksum matches the file name and the stored checksum. A valid checksum does not prove historical correctness.");
}

function publicationCheck(): ValidationCheck {
  return check("published_before_cutoff", "UNVERIFIED", [], "No provider publication time was supplied. publishedAt was not fabricated, and the snapshot was not promoted.");
}

function matchParticipationCheck(): ValidationCheck {
  return check(
    "independent_match_participation",
    "UNVERIFIED",
    [],
    "Player-match participation was not available. Fixture kickoffs were not treated as player appearances.",
  );
}

function datedMembershipCheck(): ValidationCheck {
  return check("dated_team_membership", "UNVERIFIED", [], "No dated team membership was available. An observed club id is not historical membership.");
}

function trainingEligibilityCheck(snapshots: AssembledSnapshot[]): ValidationCheck {
  const eligible = snapshots.flatMap((snapshot) => snapshot.parsedRecords).filter((record) => record.trainingEligible !== false || record.productionEligible !== false);
  if (eligible.length > 0) {
    return check("training_eligibility", "FAIL", eligible.map((record) => record.providerPlayerId), "A research row was marked eligible for training.");
  }
  return check("training_eligibility", "PASS", [], "No research row is eligible for training or production features.");
}

function check(id: string, status: ValidationStatus, examples: string[], detail: string, count = examples.length): ValidationCheck {
  return { id, status, count, examples: examples.slice(0, DECREASE_EXAMPLE_LIMIT), detail };
}

export function assignValidationStatus(snapshots: AssembledSnapshot[], status: ValidationStatus): void {
  for (const snapshot of snapshots) {
    for (const record of snapshot.parsedRecords) {
      record.historicalValidationStatus = status;
    }
  }
}

export function parsedRecords(snapshot: AssembledSnapshot): ResearchPlayerRecord[] {
  return snapshot.parsedRecords;
}
