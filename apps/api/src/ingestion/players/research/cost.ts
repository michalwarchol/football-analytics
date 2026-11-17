import type { ResearchProvenance } from "./schema.js";

/**
 * Illustrated acquisition arithmetic for five leagues and ten seasons.
 * Every figure is a product of the labeled assumptions. None of them is an authorization to call FootyStats.
 */
export const INGESTION_ASSUMPTIONS = {
  leagues: ["Premier League", "La Liga", "Serie A", "Bundesliga", "Ligue 1"],
  seasonStart: "2016/2017",
  seasonEnd: "2025/2026",
  seasonsPerLeague: 10,
  pagesPerSnapshot: 4,
  bytesPerPage: 450_000,
  matchdaysPerSeason: 38,
  calendarMonthsInSeason: 10,
  calendarWeeksInSeason: 43,
  sparseCutoffsPerSeason: 3,
  retryMultiplier: 2,
  playerMatchParticipationAvailable: false,
  measuredEvidence: {
    largestObservedPageBytes: 445_446,
    premierLeague2022Pages: [3, 4],
    premierLeague2026Pages: 3,
    note: "pagesPerSnapshot uses the largest observed complete Premier League snapshot, which is 4. Other leagues were not measured. bytesPerPage rounds that largest page up to 450000.",
  },
} as const;

export interface AcquisitionStrategy {
  id: "A_MATCHDAY" | "B_CALENDAR" | "C_SPARSE" | "D_HYBRID";
  name: string;
  assumptions: string[];
  successfulRequests: number | null;
  httpAttemptsIncludingOneRetry: number | null;
  storedSnapshots: number | null;
  temporalResolution: string;
  coverage: string;
  storageBytes: number | null;
  featureStaleness: string;
  leakageRisk: string;
  expectedUsefulness: string;
  authorized: false;
}

export interface CutoffAssociation {
  selectedRequestedCutoff: string | null;
  retrospectiveAssociation: boolean;
  productionEligible: false;
  authorizedByThisDataset: false;
  reason: string;
}

export interface SnapshotCandidate {
  requestedCutoff: string | null;
  fetchedAt: string | null;
  firstObservedAt: string | null;
  publishedAt: string | null;
  provenance: ResearchProvenance;
}

export function ingestionCostComparison(): {
  authorized: false;
  assumptions: typeof INGESTION_ASSUMPTIONS;
  strategies: AcquisitionStrategy[];
  associationRule: string[];
} {
  const leagueSeasons = INGESTION_ASSUMPTIONS.leagues.length * INGESTION_ASSUMPTIONS.seasonsPerLeague;
  const matchdaySnapshots = leagueSeasons * INGESTION_ASSUMPTIONS.matchdaysPerSeason;
  const monthlySnapshots = leagueSeasons * INGESTION_ASSUMPTIONS.calendarMonthsInSeason;
  const sparseSnapshots = leagueSeasons * INGESTION_ASSUMPTIONS.sparseCutoffsPerSeason;
  return {
    authorized: false,
    assumptions: INGESTION_ASSUMPTIONS,
    strategies: [
      strategy({
        id: "A_MATCHDAY",
        name: "Snapshot before every matchday",
        snapshots: matchdaySnapshots,
        resolution: "One reconstructed snapshot before each illustrated matchday.",
        coverage: "Fifty league-seasons at matchday spacing, using the assumed 4 pages. Bundesliga's 34 matchdays are not separated, so 38 is an upper illustration.",
        staleness: "Up to one matchday, and only if the snapshot cutoff really excludes later matches.",
        leakage: "High if a later requestedCutoff or the download time is used. A reconstructed body still has no publication time.",
        usefulness: "Exploratory comparison of cumulative totals. Not sufficient for prospective player features.",
        extraAssumptions: ["Matchdays per season are assumed to be 38 for every league."],
      }),
      strategy({
        id: "B_CALENDAR",
        name: "Snapshot at fixed calendar intervals",
        snapshots: monthlySnapshots,
        resolution: "One reconstructed snapshot per month from August through May.",
        coverage: "Fifty league-seasons at monthly spacing. A weekly alternative would be 50 seasons times 43 weeks, which is 2150 snapshots and 8600 requests under the same page assumption.",
        staleness: "Up to about one month.",
        leakage: "The same publication-time gap as strategy A, with a coarser cutoff grid.",
        usefulness: "Enough to see whether season totals move between months. Weak for match-level player features.",
        extraAssumptions: ["The season is assumed to span 10 calendar months, August through May."],
      }),
      strategy({
        id: "C_SPARSE",
        name: "Sparse historical snapshots with conservative as-of selection",
        snapshots: sparseSnapshots,
        resolution: "Three reconstructed cutoffs per season, for example early, middle, and late.",
        coverage: "Fifty league-seasons at three cutoffs. A match uses only a snapshot whose requested cutoff is strictly earlier.",
        staleness: "Often months. A match before the first cutoff has no snapshot.",
        leakage: "Lower chance of picking a nearby future snapshot, and the publication time is still unknown.",
        usefulness: "A research grid for population changes and cumulative movement. Conservative as-of selection avoids a later cutoff and still does not create a pre-match feature.",
        extraAssumptions: ["Three cutoffs per season are an illustration, not a measured optimum."],
      }),
      {
        id: "D_HYBRID",
        name: "Reconstructed snapshots plus verified player-match participation",
        assumptions: [
          "Player-match participation is not available in the stored match payloads.",
          "This strategy does not price one request per player per fixture.",
          "Snapshot volume matches the sparse grid until a match-detail path is confirmed.",
        ],
        successfulRequests: null,
        httpAttemptsIncludingOneRetry: null,
        storedSnapshots: sparseSnapshots,
        temporalResolution: "Sparse reconstructed cutoffs, plus match participation only if a later confirmed feed supplies it.",
        coverage: "Snapshot coverage matches strategy C. Participation coverage is unverified.",
        storageBytes: storageBytes(sparseSnapshots),
        featureStaleness: "Snapshot staleness matches strategy C. Participation staleness cannot be estimated.",
        leakageRisk: "A participation row first observed after kickoff would leak. No such row is available, so the risk is not measured.",
        expectedUsefulness: "Useful only after participation and a publication time both exist. Until then it does not improve on strategy C.",
        authorized: false,
      },
    ],
    associationRule: [
      "Keep the match prediction cutoff separate from kickoff, fetch time, source publication time, and observation time.",
      "A reconstructed snapshot is eligible for retrospective association only when its requestedCutoff is strictly before the prediction cutoff.",
      "Among those snapshots, associate the latest requestedCutoff. A snapshot from after the cutoff is never selected.",
      "fetchedAt is not a selection key. A file downloaded in November 2026 for an October 2022 cutoff was not observed in October 2022.",
      "CURRENT_OBSERVATION can be associated only when firstObservedAt and publishedAt are both strictly before the prediction cutoff. A null publishedAt does not qualify.",
      "VERIFIED_CONTEMPORANEOUS_OBSERVATION would require a provider publication time strictly before the cutoff. This dataset does not contain that label.",
      "Retrospective association does not make the row eligible for prospective modeling or production training.",
    ],
  };
}

export function associateSnapshotWithPredictionCutoff(input: {
  snapshots: SnapshotCandidate[];
  predictionCutoff: string;
}): CutoffAssociation {
  const cutoff = Date.parse(input.predictionCutoff);
  const reconstructed = input.snapshots
    .filter((snapshot) => snapshot.provenance === "RECONSTRUCTED_HISTORICAL_SNAPSHOT" && snapshot.requestedCutoff !== null)
    .filter((snapshot) => Date.parse(snapshot.requestedCutoff ?? "") < cutoff)
    .sort((left, right) => Date.parse(left.requestedCutoff ?? "") - Date.parse(right.requestedCutoff ?? ""));
  const selected = reconstructed.at(-1) ?? null;
  const currentBlocked = input.snapshots.some((snapshot) => snapshot.provenance === "CURRENT_OBSERVATION" && snapshot.publishedAt === null);
  if (!selected) {
    return {
      selectedRequestedCutoff: null,
      retrospectiveAssociation: false,
      productionEligible: false,
      authorizedByThisDataset: false,
      reason: currentBlocked
        ? "No reconstructed cutoff is strictly before the prediction cutoff. The current observation has no publication time, so it is not associated either."
        : "No snapshot has a requested cutoff strictly before the prediction cutoff.",
    };
  }
  return {
    selectedRequestedCutoff: selected.requestedCutoff,
    retrospectiveAssociation: true,
    productionEligible: false,
    authorizedByThisDataset: false,
    reason: `Retrospective association uses requested cutoff ${selected.requestedCutoff}. fetchedAt ${selected.fetchedAt ?? "null"} is not the observation time. The snapshot stays reconstructed and is not production-eligible.`,
  };
}

function strategy(input: {
  id: AcquisitionStrategy["id"];
  name: string;
  snapshots: number;
  resolution: string;
  coverage: string;
  staleness: string;
  leakage: string;
  usefulness: string;
  extraAssumptions: string[];
}): AcquisitionStrategy {
  const requests = input.snapshots * INGESTION_ASSUMPTIONS.pagesPerSnapshot;
  return {
    id: input.id,
    name: input.name,
    assumptions: [
      `${INGESTION_ASSUMPTIONS.leagues.length} leagues and ${INGESTION_ASSUMPTIONS.seasonsPerLeague} seasons, ${INGESTION_ASSUMPTIONS.seasonStart} through ${INGESTION_ASSUMPTIONS.seasonEnd}.`,
      `${INGESTION_ASSUMPTIONS.pagesPerSnapshot} pages per snapshot and ${INGESTION_ASSUMPTIONS.bytesPerPage} bytes per page.`,
      "One successful request per page. The HTTP figure includes one retry and is not a granted budget.",
      ...input.extraAssumptions,
    ],
    successfulRequests: requests,
    httpAttemptsIncludingOneRetry: requests * INGESTION_ASSUMPTIONS.retryMultiplier,
    storedSnapshots: input.snapshots,
    temporalResolution: input.resolution,
    coverage: input.coverage,
    storageBytes: storageBytes(input.snapshots),
    featureStaleness: input.staleness,
    leakageRisk: input.leakage,
    expectedUsefulness: input.usefulness,
    authorized: false,
  };
}

function storageBytes(snapshots: number): number {
  return snapshots * INGESTION_ASSUMPTIONS.pagesPerSnapshot * INGESTION_ASSUMPTIONS.bytesPerPage;
}
