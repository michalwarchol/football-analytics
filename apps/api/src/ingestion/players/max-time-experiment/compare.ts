import { isUnixSecondsQueryValue } from "./format.js";
import { summarizeStatisticalChanges, type StatisticalSummary } from "./statistics.js";
import type {
  DatedMembership,
  ExperimentPlayer,
  ExperimentSnapshot,
  FirstAppearance,
  KnownTransfer,
  PlayerMatchEvidence,
  SeasonFixture,
  ValidationCheck,
  ValidationStatus,
} from "./types.js";

const CUMULATIVE_FIELDS = [
  "appearances",
  "minutesPlayed",
  "minutesHome",
  "minutesAway",
  "goals",
  "assists",
  "yellowCards",
  "redCards",
  "cleanSheets",
  "goalsConceded",
] as const;

type CumulativeField = (typeof CUMULATIVE_FIELDS)[number];

const EXAMPLE_LIMIT = 20;

export interface MaxTimeComparison {
  checks: ValidationCheck[];
  playersCompared: number;
  matchingPlayerIds: string[];
  statisticalSummary: StatisticalSummary;
  statisticalChanges: string[];
  chronologicalInconsistencies: string[];
  transferInconsistencies: string[];
  paginationLimitations: string[];
  missingFields: string[];
  completeSeasonCoverage: boolean;
  absencesInferred: false;
  laterMatchExclusion: ValidationStatus;
  publishedBeforeCutoff: ValidationStatus;
  historicalReconstructionConfidence: ValidationStatus;
}

export function compareMaxTimeSnapshots(input: {
  snapshots: ExperimentSnapshot[];
  fixtures: SeasonFixture[];
  firstAppearances: FirstAppearance[];
  knownTransfers: KnownTransfer[];
  matchParticipation?: PlayerMatchEvidence[];
  datedMemberships?: DatedMembership[];
  executed: boolean;
}): MaxTimeComparison {
  const snapshots = [...input.snapshots].sort((left, right) => left.label.localeCompare(right.label));
  const historical = snapshots.filter((snapshot) => snapshot.label !== "C");
  const completeSeasonCoverage =
    historical.length > 0 &&
    historical.every((snapshot) => snapshot.coverage === "COMPLETE") &&
    snapshots.every((snapshot) => snapshot.coverage === "COMPLETE" || snapshot.coverage === "STORED_COMPLETE");
  const shared = sharedPlayers(snapshots);
  const checks: ValidationCheck[] = [
    unchangedCheck(snapshots, shared, input.fixtures, completeSeasonCoverage),
    decreaseCheck(snapshots, completeSeasonCoverage),
    firstAppearanceCheck(historical, input.firstAppearances),
    transferCheck(historical, input.knownTransfers, snapshots),
    matchesAfterCutoffCheck(historical, input.fixtures),
    identityCheck(snapshots),
    paginationCheck(historical, snapshots),
    timestampCheck(snapshots),
    detailedFieldCheck(snapshots, shared),
    invalidStatisticsCheck(snapshots),
    missingFieldsCheck(snapshots),
    formatCheck(historical),
    publicationCheck(historical, input.executed),
    appearanceChronologyCheck(historical, input.fixtures),
    futureMatchInclusionCheck(historical, input.matchParticipation ?? []),
    independentTotalCheck(input.matchParticipation ?? []),
    datedMembershipCheck(historical, input.datedMemberships ?? []),
  ];
  const statistics = summarizeStatisticalChanges(snapshots);
  const laterMatchExclusion = statusOf(checks, "matches_after_requested_cutoff");
  const publishedBeforeCutoff = statusOf(checks, "published_before_cutoff");
  const confidence = reconstructionConfidence(checks, input.executed, completeSeasonCoverage, publishedBeforeCutoff);
  return {
    checks: [
      ...checks,
      {
        ...check(
          "later_match_exclusion",
          laterMatchExclusion,
          examplesOf(checks, "matches_after_requested_cutoff"),
          laterMatchExclusion === "PASS"
            ? "The compared last_match_timestamp values are not after the requested cutoff. That is match exclusion inside the response. It is not evidence that the provider published the figures before the cutoff."
            : "Later-match exclusion is a property of the returned totals. It does not prove contemporaneous publication.",
        ),
        count: checks.find((item) => item.id === "matches_after_requested_cutoff")?.count ?? 0,
      },
      check(
        "historical_reconstruction_confidence",
        confidence,
        [],
        confidence === "PASS"
          ? "Complete pages, a publication time before each cutoff, and no contradiction were all present."
          : "Confidence stays below PASS while publication time is missing, page coverage is incomplete, or a contradiction was observed. Excluding later matches does not by itself verify a historical snapshot.",
      ),
    ],
    playersCompared: shared.length,
    matchingPlayerIds: shared.map((player) => player.externalPlayerId),
    statisticalSummary: statistics.summary,
    statisticalChanges: statistics.examples,
    chronologicalInconsistencies: examplesOf(checks, "matches_after_requested_cutoff")
      .concat(examplesOf(checks, "players_before_first_known_appearance"))
      .concat(failureExamples(checks, "appearance_chronology_plausible"))
      .concat(failureExamples(checks, "future_match_inclusion")),
    transferInconsistencies: statusOf(checks, "transfers_before_actual_dates") === "FAIL" ? examplesOf(checks, "transfers_before_actual_dates") : [],
    paginationLimitations: paginationLimitations(snapshots),
    missingFields: examplesOf(checks, "missing_fields"),
    completeSeasonCoverage,
    absencesInferred: false,
    laterMatchExclusion,
    publishedBeforeCutoff,
    historicalReconstructionConfidence: confidence,
  };
}

function unchangedCheck(
  snapshots: ExperimentSnapshot[],
  shared: SharedPlayer[],
  fixtures: SeasonFixture[],
  completeSeasonCoverage: boolean,
): ValidationCheck {
  if (snapshots.filter((snapshot) => snapshot.players.length > 0).length < 2) {
    return check("statistics_unchanged_across_cutoffs", "UNVERIFIED", [], "Fewer than two snapshots contain players, so a frozen season total cannot be judged.");
  }
  if (shared.length === 0) {
    return check(
      "statistics_unchanged_across_cutoffs",
      "PARTIAL",
      [],
      "No provider player id appears in every loaded snapshot. Page 1 differences are not treated as season-wide population changes.",
    );
  }
  const unchanged = shared.filter((player) => CUMULATIVE_FIELDS.every((field) => sameValue(player.values.map((value) => value[field]))));
  const changed = shared.length - unchanged.length;
  if (!completeSeasonCoverage) {
    return check(
      "statistics_unchanged_across_cutoffs",
      "PARTIAL",
      unchanged.map((player) => player.externalPlayerId),
      `${unchanged.length} of ${shared.length} compared players have identical cumulative totals. Coverage is incomplete, so this does not show that the provider copied the current season total.`,
    );
  }
  const earliest = snapshots.find((snapshot) => snapshot.requestedCutoff);
  const laterFixtures = earliest?.requestedCutoff ? fixturesAfter(fixtures, earliest.requestedCutoff) : [];
  if (changed === 0 && laterFixtures.length > 0) {
    return check(
      "statistics_unchanged_across_cutoffs",
      "FAIL",
      unchanged.map((player) => player.externalPlayerId),
      "Complete coverage shows unchanged cumulative totals even though stored fixtures kick off after the earlier cutoff.",
    );
  }
  if (changed === 0) {
    return check("statistics_unchanged_across_cutoffs", "UNVERIFIED", [], "Totals match, and no stored fixture kicks off after the earlier cutoff, so the season may not have moved.");
  }
  return check(
    "statistics_unchanged_across_cutoffs",
    "PASS",
    [],
    "On complete coverage the compared players are not a single frozen total. This does not verify publication time.",
  );
}

function decreaseCheck(snapshots: ExperimentSnapshot[], completeSeasonCoverage: boolean): ValidationCheck {
  const decreases: string[] = [];
  let pairs = 0;
  for (let index = 0; index < snapshots.length; index += 1) {
    for (let laterIndex = index + 1; laterIndex < snapshots.length; laterIndex += 1) {
      const earlier = snapshots[index];
      const later = snapshots[laterIndex];
      if (!earlier || !later) {
        continue;
      }
      const laterById = new Map(later.players.map((player) => [player.externalPlayerId, player]));
      for (const player of earlier.players) {
        const match = laterById.get(player.externalPlayerId);
        if (!match) {
          continue;
        }
        pairs += 1;
        for (const field of CUMULATIVE_FIELDS) {
          const before = player[field];
          const after = match[field];
          if (before !== null && after !== null && after < before) {
            decreases.push(`${player.externalPlayerId}:${field}:${before}->${after}:${earlier.label}->${later.label}`);
          }
        }
      }
    }
  }
  if (decreases.length > 0) {
    return check(
      "unexpected_cumulative_decreases",
      "FAIL",
      unique(decreases),
      "A later cutoff returned a smaller cumulative total for the same provider player id. This can be a provider correction. Match rows were not used to reclassify it.",
    );
  }
  if (pairs === 0) {
    return check("unexpected_cumulative_decreases", "UNVERIFIED", [], "No player id could be paired across two cutoffs.");
  }
  if (!completeSeasonCoverage) {
    return check("unexpected_cumulative_decreases", "PARTIAL", [], "No decrease was seen for paired players. Players absent from this page were not judged.");
  }
  return check("unexpected_cumulative_decreases", "PASS", [], "Paired cumulative totals did not decrease.");
}

function firstAppearanceCheck(historical: ExperimentSnapshot[], appearances: FirstAppearance[]): ValidationCheck {
  if (historical.length === 0) {
    return check("players_before_first_known_appearance", "UNVERIFIED", [], "No max_time snapshot was loaded.");
  }
  const firstById = new Map(appearances.map((appearance) => [appearance.externalPlayerId, appearance.firstKickoff]));
  const failures: string[] = [];
  let unknown = 0;
  for (const snapshot of historical) {
    if (!snapshot.requestedCutoff) {
      continue;
    }
    for (const player of snapshot.players) {
      if (player.appearances === null || player.appearances <= 0) {
        continue;
      }
      const first = firstById.get(player.externalPlayerId);
      if (!first) {
        unknown += 1;
        continue;
      }
      if (Date.parse(first) > Date.parse(snapshot.requestedCutoff)) {
        failures.push(`${player.externalPlayerId}:${snapshot.label}:first=${first}`);
      }
    }
  }
  if (failures.length > 0) {
    return check("players_before_first_known_appearance", "FAIL", unique(failures), "A player with appearances was returned before the earliest stored appearance for that provider id.");
  }
  if (appearances.length === 0 || unknown > 0) {
    return check(
      "players_before_first_known_appearance",
      "PARTIAL",
      [],
      "Some players on the page have no stored first appearance. Absence from page 1 is not treated as evidence.",
    );
  }
  return check("players_before_first_known_appearance", "PASS", [], "Every compared player with appearances has a stored first kickoff at or before the cutoff.");
}

function transferCheck(historical: ExperimentSnapshot[], transfers: KnownTransfer[], snapshots: ExperimentSnapshot[]): ValidationCheck {
  const undated = undatedClubChanges(snapshots);
  if (transfers.length === 0) {
    return check(
      "transfers_before_actual_dates",
      "UNVERIFIED",
      undated,
      undated.length > 0
        ? "Club ids differ across cutoffs. No dated transfer was supplied, so the change is not called early or late."
        : "No dated transfer was supplied. A missing player on page 1 is not a transfer result.",
    );
  }
  if (historical.length === 0) {
    return check("transfers_before_actual_dates", "UNVERIFIED", [], "Dated transfers cannot be checked until a max_time snapshot is loaded.");
  }
  const failures: string[] = [];
  const absent: string[] = [];
  for (const transfer of transfers) {
    for (const snapshot of historical) {
      if (!snapshot.requestedCutoff) {
        continue;
      }
      const player = snapshot.players.find((candidate) => candidate.externalPlayerId === transfer.externalPlayerId);
      if (!player) {
        if (snapshot.coverage !== "COMPLETE") {
          absent.push(`${transfer.externalPlayerId}:${snapshot.label}:not_on_page`);
        }
        continue;
      }
      const clubs = [player.clubTeamId, player.loanTeamId];
      if (clubs.includes(transfer.toClubId) && Date.parse(snapshot.requestedCutoff) < Date.parse(transfer.transferAt)) {
        failures.push(`${transfer.externalPlayerId}:${snapshot.label}:club=${transfer.toClubId}:transfer=${transfer.transferAt}`);
      }
    }
  }
  if (failures.length > 0) {
    return check("transfers_before_actual_dates", "FAIL", unique(failures), "The destination club id is already present before the supplied transfer time.");
  }
  if (absent.length > 0) {
    return check("transfers_before_actual_dates", "PARTIAL", unique(absent), "A dated transfer belongs to a player who is not on this page. The absence was not inferred.");
  }
  return check("transfers_before_actual_dates", "PASS", [], "Players present on the page do not show the destination club before the supplied transfer time.");
}

function matchesAfterCutoffCheck(historical: ExperimentSnapshot[], fixtures: SeasonFixture[]): ValidationCheck {
  if (historical.length === 0) {
    return check("matches_after_requested_cutoff", "UNVERIFIED", [], "No max_time response was available to compare with last_match_timestamp.");
  }
  const failures: string[] = [];
  let missingLastMatch = 0;
  for (const snapshot of historical) {
    if (!snapshot.requestedCutoff) {
      continue;
    }
    const laterFixtures = fixturesAfter(fixtures, snapshot.requestedCutoff).length;
    for (const player of snapshot.players) {
      if (player.lastMatchTimestampInvalid) {
        continue;
      }
      if (!player.lastMatchAt) {
        if ((player.appearances ?? 0) > 0) {
          missingLastMatch += 1;
        }
        continue;
      }
      if (Date.parse(player.lastMatchAt) > Date.parse(snapshot.requestedCutoff)) {
        failures.push(`${player.externalPlayerId}:${snapshot.label}:last_match=${player.lastMatchAt}:fixtures_after_cutoff=${laterFixtures}`);
      }
    }
  }
  if (failures.length > 0) {
    return check("matches_after_requested_cutoff", "FAIL", unique(failures), "last_match_timestamp is after the requested max_time cutoff.");
  }
  if (missingLastMatch > 0) {
    return check("matches_after_requested_cutoff", "PARTIAL", [], "Some players with appearances have no last_match_timestamp, so exclusion of later matches is incomplete.");
  }
  return check("matches_after_requested_cutoff", "PASS", [], "Every parsed last_match_timestamp is at or before the requested cutoff.");
}

function identityCheck(snapshots: ExperimentSnapshot[]): ValidationCheck {
  if (snapshots.length === 0 || snapshots.every((snapshot) => snapshot.players.length === 0 && snapshot.missingPlayerIds === 0)) {
    return check("player_identities", "UNVERIFIED", [], "No player rows were available.");
  }
  const problems = snapshots.flatMap((snapshot) => [
    ...snapshot.duplicatePlayerIds.map((id) => `${snapshot.label}:duplicate:${id}`),
    ...snapshot.identityMismatches.map((id) => `${snapshot.label}:mismatch:${id}`),
    ...(snapshot.missingPlayerIds > 0 ? [`${snapshot.label}:missing_ids:${snapshot.missingPlayerIds}`] : []),
  ]);
  if (problems.length > 0) {
    return check("player_identities", "FAIL", unique(problems), "A row is missing a provider player id, repeats one, or disagrees with the stored provider id.");
  }
  return check("player_identities", "PASS", [], "Rows were matched only by provider player id.");
}

function paginationCheck(historical: ExperimentSnapshot[], snapshots: ExperimentSnapshot[]): ValidationCheck {
  if (historical.length === 0) {
    const stored = snapshots.find((snapshot) => snapshot.label === "C");
    if (stored && (stored.coverage === "STORED_PARTIAL" || stored.coverage === "PAGE_1_ONLY")) {
      return check("pagination_inconsistencies", "PARTIAL", [], "The stored observation does not claim a complete page set, and no max_time page was requested.");
    }
    return check("pagination_inconsistencies", "UNVERIFIED", [], "No max_time page was requested, so provider pagination was not checked.");
  }
  const contradictions = historical.flatMap((snapshot) => paginationContradictions(snapshot));
  if (contradictions.length > 0) {
    return check("pagination_inconsistencies", "FAIL", contradictions, "The pager disagrees with the requested page or the returned row count.");
  }
  if (historical.some((snapshot) => snapshot.coverage !== "COMPLETE")) {
    return check(
      "pagination_inconsistencies",
      "PARTIAL",
      historical.filter((snapshot) => snapshot.coverage !== "COMPLETE").map((snapshot) => `${snapshot.label}:max_page=${snapshot.pagination?.maxPage ?? "missing"}`),
      "The loaded pages are not a complete population. Players on missing pages stay missing, and page order is not an identity.",
    );
  }
  return check("pagination_inconsistencies", "PASS", [], "Each requested page reports a single consistent page.");
}

function timestampCheck(snapshots: ExperimentSnapshot[]): ValidationCheck {
  const invalid = snapshots.flatMap((snapshot) =>
    snapshot.players.filter((player) => player.lastMatchTimestampInvalid).map((player) => `${snapshot.label}:${player.externalPlayerId}`),
  );
  if (invalid.length > 0) {
    return check("invalid_timestamps", "FAIL", unique(invalid), "last_match_timestamp is present but is not a positive whole UNIX second.");
  }
  if (snapshots.length === 0) {
    return check("invalid_timestamps", "UNVERIFIED", [], "No snapshot was loaded.");
  }
  return check("invalid_timestamps", "PASS", [], "Present last_match_timestamp values are positive whole UNIX seconds. Zero and a missing value stay missing.");
}

function detailedFieldCheck(snapshots: ExperimentSnapshot[], shared: SharedPlayer[]): ValidationCheck {
  const anyDetailed = snapshots.some((snapshot) => snapshot.players.some((player) => player.detailedKeys.length > 0));
  if (!anyDetailed || shared.length === 0) {
    return check("detailed_field_differences", "UNVERIFIED", [], "Detailed statistic fields were not available on a shared set of provider player ids.");
  }
  const differences = shared
    .filter((player) => !sameKeys(player.detailedKeys))
    .map((player) => `${player.externalPlayerId}:${player.detailedKeys.map((keys) => keys.join("|") || "-").join(" vs ")}`);
  if (differences.length > 0) {
    return check("detailed_field_differences", "PARTIAL", unique(differences), "The detailed field names differ across cutoffs. Their historical meaning stays unverified.");
  }
  return check("detailed_field_differences", "UNVERIFIED", [], "Matching detailed field names do not show that the values obey max_time.");
}

function invalidStatisticsCheck(snapshots: ExperimentSnapshot[]): ValidationCheck {
  const invalid = snapshots.flatMap((snapshot) =>
    snapshot.players
      .filter((player) => player.issues.some((issue) => issue.startsWith("negative_value:") || issue.startsWith("non_integer:") || issue.startsWith("invalid_number:")))
      .map((player) => `${snapshot.label}:${player.externalPlayerId}:${player.issues.join(",")}`),
  );
  if (snapshots.length === 0) {
    return check("invalid_statistics", "UNVERIFIED", [], "No snapshot was loaded.");
  }
  if (invalid.length > 0) {
    return check("invalid_statistics", "FAIL", unique(invalid), "A cumulative statistic was negative, fractional, or not a number. It was not coerced to zero.");
  }
  return check("invalid_statistics", "PASS", [], "No invalid cumulative statistic was present on the loaded rows.");
}

function missingFieldsCheck(snapshots: ExperimentSnapshot[]): ValidationCheck {
  if (snapshots.length === 0) {
    return check("missing_fields", "UNVERIFIED", [], "No snapshot was loaded.");
  }
  const missing = new Set<string>();
  for (const snapshot of snapshots) {
    for (const field of CUMULATIVE_FIELDS) {
      if (snapshot.players.length > 0 && snapshot.players.every((player) => player[field] === null)) {
        missing.add(`${snapshot.label}:${field}`);
      }
    }
    if (snapshot.players.length > 0 && snapshot.players.every((player) => player.detailedKeys.length === 0)) {
      missing.add(`${snapshot.label}:detailed`);
    }
  }
  if (missing.size === 0) {
    return check("missing_fields", "PARTIAL", [], "The loaded rows contain the compared base fields. Detailed fields are still not verified historical statistics.");
  }
  return check("missing_fields", "PARTIAL", [...missing], "A compared field is null on every loaded row of a snapshot, or detailed statistics are absent. Null stays null.");
}

function formatCheck(historical: ExperimentSnapshot[]): ValidationCheck {
  const mismatches = historical.filter(
    (snapshot) =>
      snapshot.requestedCutoff === null ||
      snapshot.maxTimeParameter === null ||
      !isUnixSecondsQueryValue(snapshot.maxTimeParameter, snapshot.requestedCutoff),
  );
  if (mismatches.length > 0) {
    return check("max_time_parameter_format", "FAIL", mismatches.map((snapshot) => snapshot.label), "A requested cutoff was not encoded as a base-10 UNIX second.");
  }
  return check(
    "max_time_parameter_format",
    "PASS",
    [],
    "The parameter is a base-10 UNIX second in UTC, matching the documented league-players contract and the existing client. This run has not confirmed live semantics.",
  );
}

function publicationCheck(historical: ExperimentSnapshot[], executed: boolean): ValidationCheck {
  if (!executed || historical.length === 0) {
    return check(
      "published_before_cutoff",
      "UNVERIFIED",
      [],
      "No publication timestamp was supplied. A reconstructed response, even one that excludes later matches, was not published before the cutoff by this evidence.",
    );
  }
  const verified = historical.every(
    (snapshot) =>
      snapshot.publishedAt !== null &&
      snapshot.requestedCutoff !== null &&
      Date.parse(snapshot.publishedAt) < Date.parse(snapshot.requestedCutoff),
  );
  if (!verified) {
    return check(
      "published_before_cutoff",
      "UNVERIFIED",
      [],
      "The provider response has no publication time strictly before the cutoff. Match exclusion is a separate result.",
    );
  }
  return check("published_before_cutoff", "PASS", [], "Each historical response carries a publication time strictly before its cutoff.");
}

function reconstructionConfidence(
  checks: ValidationCheck[],
  executed: boolean,
  completeSeasonCoverage: boolean,
  publishedBeforeCutoff: ValidationStatus,
): ValidationStatus {
  if (!executed) {
    return "UNVERIFIED";
  }
  const empirical = checks.filter((item) => item.id !== "published_before_cutoff" && item.id !== "max_time_parameter_format" && item.id !== "missing_fields");
  if (empirical.some((item) => item.status === "FAIL")) {
    return "FAIL";
  }
  if (publishedBeforeCutoff === "PASS" && completeSeasonCoverage && empirical.every((item) => item.status === "PASS")) {
    return "PASS";
  }
  if (empirical.some((item) => item.status === "PARTIAL" || item.status === "PASS")) {
    return "PARTIAL";
  }
  return "UNVERIFIED";
}

function paginationLimitations(snapshots: ExperimentSnapshot[]): string[] {
  return snapshots
    .filter((snapshot) => snapshot.coverage !== "COMPLETE" && snapshot.coverage !== "STORED_COMPLETE")
    .map((snapshot) => `${snapshot.label}:${snapshot.coverage}:page_order_not_assumed_stable`);
}

function paginationContradictions(snapshot: ExperimentSnapshot): string[] {
  const audits = snapshot.pageAudits ?? [];
  const problems = (audits.length > 0 ? audits : [snapshot.pagination]).flatMap((page) => pageProblems(snapshot.label, page));
  if (audits.length > 1) {
    if (new Set(audits.map((page) => page.maxPage)).size > 1) {
      problems.push(`${snapshot.label}:max_page_disagrees`);
    }
    if (new Set(audits.map((page) => page.totalResults)).size > 1) {
      problems.push(`${snapshot.label}:total_results_disagrees`);
    }
  }
  if (snapshot.coverage === "INCONSISTENT" && problems.length === 0) {
    problems.push(`${snapshot.label}:population_inconsistent`);
  }
  return problems;
}

function pageProblems(label: string, pagination: ExperimentSnapshot["pagination"]): string[] {
  if (!pagination || pagination.currentPage === null || pagination.maxPage === null) {
    return [`${label}:pager_missing`];
  }
  const requested = pagination.requestedPage ?? 1;
  const problems: string[] = [];
  if (pagination.currentPage !== requested) {
    problems.push(`${label}:current_page=${pagination.currentPage}`);
  }
  if (pagination.maxPage < pagination.currentPage) {
    problems.push(`${label}:max_page=${pagination.maxPage}`);
  }
  if (pagination.resultsPerPage !== null && pagination.returnedCount > pagination.resultsPerPage) {
    problems.push(`${label}:returned=${pagination.returnedCount}`);
  }
  if (pagination.maxPage === 1 && pagination.totalResults !== null && pagination.totalResults !== pagination.returnedCount) {
    problems.push(`${label}:total_results=${pagination.totalResults}`);
  }
  return problems;
}

const COUNTABLE_ABSENCES = new Set(["CANCELLED", "POSTPONED", "ABANDONED"]);

function appearanceChronologyCheck(historical: ExperimentSnapshot[], fixtures: SeasonFixture[]): ValidationCheck {
  if (historical.length === 0) {
    return check("appearance_chronology_plausible", "UNVERIFIED", [], "No max_time snapshot was loaded.");
  }
  const fixturesHaveTeams = fixtures.some((fixture) => fixture.homeTeamExternalId || fixture.awayTeamExternalId);
  if (!fixturesHaveTeams) {
    return check(
      "appearance_chronology_plausible",
      "UNVERIFIED",
      [],
      "Stored fixtures do not identify the clubs, so an appearance total cannot be placed on a dated schedule. The total is not independently verified.",
    );
  }
  const failures: string[] = [];
  let unverified = 0;
  let checked = 0;
  for (const snapshot of historical) {
    if (!snapshot.requestedCutoff) {
      continue;
    }
    for (const player of snapshot.players) {
      if (player.appearances === null || player.appearances <= 0) {
        continue;
      }
      const teams = [player.clubTeamId, player.loanTeamId].filter((team): team is string => team !== null);
      if (teams.length === 0 || !fixtures.some((fixture) => fixtureInvolves(fixture, teams))) {
        unverified += 1;
        continue;
      }
      const beforeCutoff = fixtures.filter(
        (fixture) =>
          Date.parse(fixture.kickoffTime) <= Date.parse(snapshot.requestedCutoff ?? "") &&
          fixtureInvolves(fixture, teams) &&
          !COUNTABLE_ABSENCES.has(fixture.status),
      );
      if (player.appearances > beforeCutoff.length) {
        failures.push(`${player.externalPlayerId}:${snapshot.label}:appearances=${player.appearances}:club_fixtures=${beforeCutoff.length}`);
      } else {
        checked += 1;
      }
    }
  }
  if (failures.length > 0) {
    return check(
      "appearance_chronology_plausible",
      "FAIL",
      unique(failures),
      "Appearances exceed the stored club fixtures at or before the cutoff. This is an upper bound, not an independent total.",
    );
  }
  if (unverified > 0 || checked === 0) {
    return check(
      "appearance_chronology_plausible",
      "UNVERIFIED",
      [],
      "At least one player with appearances has no dated club fixture. That total stays unverified.",
    );
  }
  return check(
    "appearance_chronology_plausible",
    "PASS",
    [],
    "Positive appearance counts do not exceed the stored club fixtures before the cutoff. This does not verify the total.",
  );
}

function futureMatchInclusionCheck(historical: ExperimentSnapshot[], evidence: PlayerMatchEvidence[]): ValidationCheck {
  if (historical.length === 0) {
    return check("future_match_inclusion", "UNVERIFIED", [], "No max_time snapshot was loaded.");
  }
  if (evidence.length === 0) {
    return check(
      "future_match_inclusion",
      "UNVERIFIED",
      [],
      "Individual player match participation is unavailable. Fixture kickoffs alone do not show whether a season total includes a later match.",
    );
  }
  const failures: string[] = [];
  let missingPlayers = 0;
  let confirmed = 0;
  for (const snapshot of historical) {
    if (!snapshot.requestedCutoff) {
      continue;
    }
    const cutoff = Date.parse(snapshot.requestedCutoff);
    for (const player of snapshot.players) {
      const rows = evidence.filter((row) => row.externalPlayerId === player.externalPlayerId);
      const needsEvidence = (player.appearances ?? 0) > 0 || numericFields(player).some((value) => value !== null && value > 0);
      if (rows.length === 0) {
        if (needsEvidence) {
          missingPlayers += 1;
        }
        continue;
      }
      const pre = rows.filter((row) => Date.parse(row.kickoffTime) <= cutoff);
      const post = rows.filter((row) => Date.parse(row.kickoffTime) > cutoff);
      const comparisons: Array<[string, number | null, number | null, number | null]> = [
        ["appearances", player.appearances, pre.length, rows.length],
        ["minutesPlayed", player.minutesPlayed, sumOrUnknown(pre.map((row) => row.minutesPlayed)), sumOrUnknown(rows.map((row) => row.minutesPlayed))],
        ["goals", player.goals, sumOrUnknown(pre.map((row) => row.goals)), sumOrUnknown(rows.map((row) => row.goals))],
        ["assists", player.assists, sumOrUnknown(pre.map((row) => row.assists)), sumOrUnknown(rows.map((row) => row.assists))],
        ["yellowCards", player.yellowCards, sumOrUnknown(pre.map((row) => row.yellowCards)), sumOrUnknown(rows.map((row) => row.yellowCards))],
        ["redCards", player.redCards, sumOrUnknown(pre.map((row) => row.redCards)), sumOrUnknown(rows.map((row) => row.redCards))],
      ];
      let playerFailed = false;
      let playerIncomplete = false;
      for (const [field, total, preSum, allSum] of comparisons) {
        if (total === null) {
          continue;
        }
        if (preSum === null || allSum === null) {
          playerIncomplete = true;
          continue;
        }
        if (total > preSum && total <= allSum && post.length > 0) {
          failures.push(`${player.externalPlayerId}:${snapshot.label}:${field}:${total}:pre=${preSum}`);
          playerFailed = true;
        }
      }
      if (!playerFailed && !playerIncomplete) {
        confirmed += 1;
      } else if (!playerFailed) {
        missingPlayers += 1;
      }
    }
  }
  if (failures.length > 0) {
    return check(
      "future_match_inclusion",
      "FAIL",
      unique(failures),
      "A returned total is larger than the pre-cutoff match rows and is reached only by including a later match.",
    );
  }
  if (missingPlayers > 0 || confirmed === 0) {
    return check(
      "future_match_inclusion",
      "UNVERIFIED",
      [],
      "Match participation does not cover every player with a returned total. Those totals are not independently verified.",
    );
  }
  return check(
    "future_match_inclusion",
    "PASS",
    [],
    "Pre-cutoff match rows account for the fields they contain. Home minutes, away minutes, clean sheets, and goals conceded remain unverified, and this is not a publication time.",
  );
}

function independentTotalCheck(evidence: PlayerMatchEvidence[]): ValidationCheck {
  if (evidence.length === 0) {
    return check(
      "independent_total_verification",
      "UNVERIFIED",
      [],
      "Available fixture rows do not identify player participation. No season total is independently verified.",
    );
  }
  return check(
    "independent_total_verification",
    "PARTIAL",
    [],
    "Player match rows can contradict a total, but they do not verify home minutes, away minutes, clean sheets, or goals conceded.",
  );
}

function datedMembershipCheck(historical: ExperimentSnapshot[], memberships: DatedMembership[]): ValidationCheck {
  const dated = memberships.filter((membership) => membership.boundariesKnown && membership.validFrom);
  if (historical.length === 0 || dated.length === 0) {
    return check(
      "team_membership_dated_evidence",
      "UNVERIFIED",
      [],
      "No dated team membership covers the cutoff. A current club id is not historical evidence, and a missing player is not a transfer.",
    );
  }
  const failures: string[] = [];
  let covered = 0;
  let uncovered = 0;
  for (const snapshot of historical) {
    if (!snapshot.requestedCutoff) {
      continue;
    }
    for (const player of snapshot.players) {
      const clubs = [player.clubTeamId, player.loanTeamId].filter((team): team is string => team !== null);
      if (clubs.length === 0) {
        continue;
      }
      const known = dated.filter((membership) => membership.externalPlayerId === player.externalPlayerId && clubs.includes(membership.externalTeamId));
      if (known.length === 0) {
        uncovered += 1;
        continue;
      }
      for (const membership of known) {
        if (membership.validFrom && Date.parse(snapshot.requestedCutoff) < Date.parse(membership.validFrom)) {
          failures.push(`${player.externalPlayerId}:${snapshot.label}:club=${membership.externalTeamId}:from=${membership.validFrom}`);
        }
      }
      covered += 1;
    }
  }
  if (failures.length > 0) {
    return check("team_membership_dated_evidence", "FAIL", unique(failures), "The club id is present before the dated membership starts.");
  }
  if (uncovered > 0 || covered === 0) {
    return check("team_membership_dated_evidence", "PARTIAL", [], "Dated memberships cover only some of the club ids on the page.");
  }
  return check("team_membership_dated_evidence", "PASS", [], "Every compared club id has a dated membership that has already started.");
}

function fixtureInvolves(fixture: SeasonFixture, teams: string[]): boolean {
  return teams.includes(fixture.homeTeamExternalId ?? "") || teams.includes(fixture.awayTeamExternalId ?? "");
}

function numericFields(player: ExperimentPlayer): Array<number | null> {
  return [player.appearances, player.minutesPlayed, player.goals, player.assists, player.yellowCards, player.redCards];
}

function sumOrUnknown(values: Array<number | null>): number | null {
  if (values.some((value) => value === null)) {
    return null;
  }
  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

function undatedClubChanges(snapshots: ExperimentSnapshot[]): string[] {
  const changes: string[] = [];
  for (let index = 0; index < snapshots.length; index += 1) {
    for (let laterIndex = index + 1; laterIndex < snapshots.length; laterIndex += 1) {
      const earlier = snapshots[index];
      const later = snapshots[laterIndex];
      if (!earlier || !later) {
        continue;
      }
      const laterById = new Map(later.players.map((player) => [player.externalPlayerId, player]));
      for (const player of earlier.players) {
        const match = laterById.get(player.externalPlayerId);
        if (!match) {
          continue;
        }
        if (player.clubTeamId !== match.clubTeamId || player.loanTeamId !== match.loanTeamId) {
          changes.push(`${player.externalPlayerId}:${earlier.label}->${later.label}`);
        }
      }
    }
  }
  return unique(changes);
}

interface SharedPlayer {
  externalPlayerId: string;
  values: ExperimentPlayer[];
  detailedKeys: string[][];
}

function sharedPlayers(snapshots: ExperimentSnapshot[]): SharedPlayer[] {
  if (snapshots.length < 2) {
    return [];
  }
  const [first, ...rest] = snapshots;
  if (!first) {
    return [];
  }
  const shared: SharedPlayer[] = [];
  for (const player of first.players) {
    const values = [player];
    const keys = [player.detailedKeys];
    let present = true;
    for (const snapshot of rest) {
      const match = snapshot.players.find((candidate) => candidate.externalPlayerId === player.externalPlayerId);
      if (!match) {
        present = false;
        break;
      }
      values.push(match);
      keys.push(match.detailedKeys);
    }
    if (present) {
      shared.push({ externalPlayerId: player.externalPlayerId, values, detailedKeys: keys });
    }
  }
  return shared.sort((left, right) => left.externalPlayerId.localeCompare(right.externalPlayerId));
}

function sameValue(values: Array<number | null>): boolean {
  return values.every((value) => value === values[0]);
}

function sameKeys(groups: string[][]): boolean {
  const [first, ...rest] = groups;
  return rest.every((keys) => keys.join("\u0000") === (first ?? []).join("\u0000"));
}

function fixturesAfter(fixtures: SeasonFixture[], cutoff: string): SeasonFixture[] {
  const cutoffMs = Date.parse(cutoff);
  return fixtures.filter((fixture) => Date.parse(fixture.kickoffTime) > cutoffMs);
}

function statusOf(checks: ValidationCheck[], id: string): ValidationStatus {
  return checks.find((item) => item.id === id)?.status ?? "UNVERIFIED";
}

function examplesOf(checks: ValidationCheck[], id: string): string[] {
  return checks.find((item) => item.id === id)?.examples ?? [];
}

function failureExamples(checks: ValidationCheck[], id: string): string[] {
  const match = checks.find((item) => item.id === id);
  return match?.status === "FAIL" ? match.examples : [];
}

function check(id: string, status: ValidationStatus, examples: string[], detail: string): ValidationCheck {
  return { id, status, count: examples.length, examples: examples.slice(0, EXAMPLE_LIMIT), detail };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
