"use client";

import { useQuery } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type {
  CompetitionSummary,
  FixtureGroupPage,
  PredictionFixtureGroup,
  PredictionSummary,
  ProspectiveLedgerSummary,
  UpcomingPredictionReport,
} from "@football-analytics/shared";
import { EmptyState, ErrorState, LoadingState } from "@/components/states";
import { apiGet } from "@/lib/api";
import { formatWarsaw } from "@/lib/format";
import { PAGE_SIZES, paginationLabel, type PredictionView } from "./query";

const fieldClass = "w-full rounded-lg border border-border bg-card px-3 py-2 text-sm";

export function PredictionsDashboard() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const view = readView(searchParams.get("view"));
  const page = positiveInteger(searchParams.get("page"), 1);
  const pageSize = readPageSize(searchParams.get("pageSize"));
  const competitionId = searchParams.get("competitionId") ?? "";
  const from = searchParams.get("from") ?? "";
  const to = searchParams.get("to") ?? "";
  const matchStatus = searchParams.get("matchStatus") ?? "";
  const policyParam = searchParams.get("policy");
  const policy = policyParam === "all" ? "" : (policyParam ?? "manual-daily-v1");
  const model = searchParams.get("model") ?? "";
  const modelVersion = searchParams.get("modelVersion") ?? "";
  const role = searchParams.get("role") ?? "";
  const sort = searchParams.get("sort") ?? "";

  function replace(next: Record<string, string | null>, resetPage = true) {
    const params = new URLSearchParams(searchParams.toString());
    if (!params.get("view")) params.set("view", view);
    for (const [key, value] of Object.entries(next)) {
      if (!value) params.delete(key);
      else params.set(key, value);
    }
    if (resetPage) params.set("page", "1");
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname);
  }

  const filters = new URLSearchParams({ view, page: String(page), pageSize: String(pageSize) });
  if (competitionId) filters.set("competitionId", competitionId);
  if (from) filters.set("from", from);
  if (to) filters.set("to", to);
  if (matchStatus) filters.set("matchStatus", matchStatus);
  if (policy) filters.set("policy", policy);
  if (model) filters.set("model", model);
  if (modelVersion) filters.set("modelVersion", modelVersion);
  if (role) filters.set("role", role);
  if (sort) filters.set("sort", sort);
  const filterKey = filters.toString();
  const summaryFilters = new URLSearchParams(filters);
  summaryFilters.delete("page");
  summaryFilters.delete("pageSize");
  summaryFilters.delete("sort");
  summaryFilters.delete("view");
  summaryFilters.delete("matchStatus");

  const competitions = useQuery({
    queryKey: ["competitions"],
    queryFn: () => apiGet<CompetitionSummary[]>("/api/competitions"),
  });
  const summary = useQuery({
    queryKey: ["prediction-summary", summaryFilters.toString()],
    queryFn: () => apiGet<ProspectiveLedgerSummary>(`/api/predictions/summary?${summaryFilters.toString()}`),
  });
  const fixtures = useQuery({
    queryKey: ["prediction-groups", filterKey],
    queryFn: () => apiGet<FixtureGroupPage>(`/api/predictions/fixtures?${filterKey}`),
  });
  const opportunities = useQuery({
    queryKey: ["prediction-opportunities"],
    queryFn: () => apiGet<UpcomingPredictionReport>("/api/predictions/opportunities"),
  });

  const totalPages = fixtures.data?.totalPages ?? 0;

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-border bg-card p-4 text-sm">
        <h2 className="text-lg font-medium">Predictions</h2>
        <p className="mt-2 text-muted">
          Each card is one fixture, one prediction policy, and one scheduled kickoff. A rescheduled kickoff stays in its own
          card. Probabilities were stored before kickoff. They are not guaranteed outcomes and they are not betting advice.
        </p>
      </section>

      <SummaryPanel summary={summary.data} pending={summary.isPending} error={summary.error} />

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Prediction views">
        {(
          [
            ["upcoming", "Upcoming"],
            ["results", "Results"],
            ["all", "All predictions"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={view === value}
            onClick={() => replace({ view: value, sort: null })}
            className={`rounded-full px-3 py-1.5 text-sm ${view === value ? "bg-accent text-zinc-950" : "bg-card ring-1 ring-border"}`}
          >
            {label}
          </button>
        ))}
      </div>

      <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" onSubmit={(event) => event.preventDefault()}>
        <label className="text-xs text-muted">
          Competition
          <select className={fieldClass} value={competitionId} onChange={(event) => replace({ competitionId: event.target.value || null })}>
            <option value="">All leagues</option>
            {(competitions.data ?? []).map((competition) => (
              <option key={competition.id} value={competition.id}>
                {competition.country} · {competition.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-muted">
          From
          <input className={fieldClass} type="date" value={from} onChange={(event) => replace({ from: event.target.value || null })} />
        </label>
        <label className="text-xs text-muted">
          To
          <input className={fieldClass} type="date" value={to} onChange={(event) => replace({ to: event.target.value || null })} />
        </label>
        <label className="text-xs text-muted">
          Fixture status
          <select className={fieldClass} value={matchStatus} onChange={(event) => replace({ matchStatus: event.target.value || null })}>
            <option value="">Any status</option>
            {["SCHEDULED", "LIVE", "FINISHED", "POSTPONED", "CANCELLED", "ABANDONED"].map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-muted">
          Policy
          <select
            className={fieldClass}
            value={policy || "all"}
            onChange={(event) => replace({ policy: event.target.value === "all" ? "all" : event.target.value })}
          >
            <option value="manual-daily-v1">manual-daily-v1</option>
            <option value="lead-24h">lead-24h</option>
            <option value="all">All policies</option>
          </select>
        </label>
        <label className="text-xs text-muted">
          Model
          <select className={fieldClass} value={model} onChange={(event) => replace({ model: event.target.value || null })}>
            <option value="">All models</option>
            <option value="xgboost_c">xgboost_c</option>
            <option value="elo">elo</option>
          </select>
        </label>
        <label className="text-xs text-muted">
          Version
          <select className={fieldClass} value={modelVersion} onChange={(event) => replace({ modelVersion: event.target.value || null })}>
            <option value="">All versions</option>
            <option value="1.0.0">1.0.0</option>
            <option value="1.1.0">1.1.0</option>
          </select>
        </label>
        <label className="text-xs text-muted">
          Role
          <select className={fieldClass} value={role} onChange={(event) => replace({ role: event.target.value || null })}>
            <option value="">Primary and shadow</option>
            <option value="PRIMARY">PRIMARY</option>
            <option value="SHADOW">SHADOW</option>
          </select>
        </label>
        <label className="text-xs text-muted">
          Sort
          <select className={fieldClass} value={sort} onChange={(event) => replace({ sort: event.target.value || null }, false)}>
            <option value="">View default</option>
            <option value="kickoff_asc">Kickoff, soonest first</option>
            <option value="kickoff_desc">Kickoff, latest first</option>
            <option value="created_desc">Prediction time, newest first</option>
            <option value="competition">Competition</option>
          </select>
        </label>
      </form>
      {model || modelVersion || role ? (
        <p className="text-sm text-muted">
          The model filter chooses which fixtures qualify. Predictions from the other versions stay on the card so they can be
          compared. Rows outside the filter are marked.
        </p>
      ) : null}

      {fixtures.isPending ? <LoadingState label="Loading fixtures…" /> : null}
      {fixtures.isError ? (
        <ErrorState message={fixtures.error instanceof Error ? fixtures.error.message : "Predictions could not be loaded."} />
      ) : null}
      {fixtures.data && fixtures.data.total === 0 ? (
        <EmptyState message="No fixtures match these filters. Stored predictions are unchanged." />
      ) : null}
      {fixtures.data && fixtures.data.total > 0 && fixtures.data.data.length === 0 ? (
        <EmptyState message="This page is empty. Go back to a page that has fixtures." />
      ) : null}

      <div className="space-y-3">
        {fixtures.data?.data.map((fixture) => (
          <FixtureCard key={fixture.groupId} fixture={fixture} />
        ))}
      </div>

      {fixtures.data ? (
        <nav className="flex flex-wrap items-center gap-3 text-sm" aria-label="Fixture pages">
          <p aria-live="polite">{paginationLabel(fixtures.data.page, fixtures.data.pageSize, fixtures.data.total)}</p>
          <button
            type="button"
            disabled={!fixtures.data.hasPrevious}
            onClick={() => replace({ page: String(page - 1) }, false)}
            className="rounded-lg bg-card px-3 py-1.5 ring-1 ring-border disabled:opacity-40"
          >
            Previous
          </button>
          <span className="text-muted">
            Page {fixtures.data.page} of {totalPages || 1}
          </span>
          <button
            type="button"
            disabled={!fixtures.data.hasNext}
            onClick={() => replace({ page: String(page + 1) }, false)}
            className="rounded-lg bg-card px-3 py-1.5 ring-1 ring-border disabled:opacity-40"
          >
            Next
          </button>
          <label className="text-muted">
            Page size
            <select
              className="ml-2 rounded-lg border border-border bg-card px-2 py-1.5"
              value={pageSize}
              onChange={(event) => replace({ pageSize: event.target.value })}
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>
        </nav>
      ) : null}

      <section className="space-y-3">
        <h2 className="text-lg font-medium">Model scores</h2>
        <p className="text-sm text-muted">
          Each row is one model version and one policy. The evaluated fixture count is the denominator. Different versions are
          not a ranking when their fixture sets differ.
        </p>
        {summary.data && summary.data.modelPerformance.length === 0 ? (
          <EmptyState message="No completed regulation results are attached for this filter." />
        ) : null}
        {summary.data && summary.data.modelPerformance.length > 0 ? (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-card text-muted">
                <tr>
                  <th className="px-3 py-2 font-medium">Model</th>
                  <th className="px-3 py-2 font-medium">Version</th>
                  <th className="px-3 py-2 font-medium">Role</th>
                  <th className="px-3 py-2 font-medium">Policy</th>
                  <th className="px-3 py-2 font-medium">Fixtures</th>
                  <th className="px-3 py-2 font-medium">Log loss</th>
                  <th className="px-3 py-2 font-medium">Brier</th>
                </tr>
              </thead>
              <tbody>
                {summary.data.modelPerformance.map((item) => (
                  <tr key={`${item.policyName}-${item.modelName}-${item.modelVersion}-${item.predictionRole}`} className="border-t border-border">
                    <td className="px-3 py-2">{item.modelName}</td>
                    <td className="px-3 py-2">{item.modelVersion}</td>
                    <td className="px-3 py-2">{item.predictionRole}</td>
                    <td className="px-3 py-2">{item.policyName}</td>
                    <td className="px-3 py-2">{item.evaluatedFixtures}</td>
                    <td className="px-3 py-2">{item.logLoss === null ? "—" : item.logLoss.toFixed(3)}</td>
                    <td className="px-3 py-2">{item.brierScore === null ? "—" : item.brierScore.toFixed(3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {summary.data ? <p className="text-sm text-muted">{summary.data.statement}</p> : null}
      </section>

      <details className="rounded-xl border border-border bg-card p-4 text-sm">
        <summary className="cursor-pointer font-medium">Upcoming prediction windows</summary>
        <p className="mt-2 text-muted">
          The manual window opens 48 hours before kickoff and closes 6 hours before kickoff. The next run is a recommendation.
          It is not scheduled.
        </p>
        {opportunities.isPending ? <LoadingState label="Loading prediction windows…" /> : null}
        {opportunities.isError ? (
          <ErrorState message={opportunities.error instanceof Error ? opportunities.error.message : "Prediction windows could not be loaded."} />
        ) : null}
        {opportunities.data && opportunities.data.fixtures.length === 0 ? (
          <p className="mt-3 text-muted">No target-league fixture is inside the prediction window right now.</p>
        ) : null}
        {opportunities.data && opportunities.data.fixtures.length > 0 ? (
          <ul className="mt-3 space-y-2">
            {opportunities.data.fixtures.map((fixture) => (
              <li key={fixture.matchId}>
                {fixture.homeTeam} vs {fixture.awayTeam}
                <span className="block text-xs text-muted">
                  {fixture.competition} · {fixture.kickoffTimeWarsaw} · {fixture.eligibility}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {opportunities.data ? <p className="mt-3">{opportunities.data.recommendation}</p> : null}
      </details>
    </div>
  );
}

function SummaryPanel({
  summary,
  pending,
  error,
}: {
  summary: ProspectiveLedgerSummary | undefined;
  pending: boolean;
  error: unknown;
}) {
  if (pending) return <LoadingState label="Loading ledger summary…" />;
  if (error) return <ErrorState message={error instanceof Error ? error.message : "The summary could not be loaded."} />;
  if (!summary) return null;
  const cards = [
    ["Fixture groups", summary.fixtureGroups],
    ["Unique matches", summary.uniqueMatches],
    ["Prediction rows", summary.predictionRows],
    ["Completed", summary.completedFixtures],
    ["Pending", summary.pendingFixtures],
    ["All four versions", summary.fullModelCoverageFixtures],
    ["Incomplete coverage", summary.incompleteModelCoverageFixtures],
    ["Unresolved", summary.unresolvedFixtures],
  ];
  return (
    <section className="space-y-3" aria-label="Ledger summary">
      <p className="text-sm text-muted">
        Operational policy {summary.operationalPolicy}. These totals cover every page. The view and fixture-status controls below change the list, not these cards.
        {summary.policiesInResult.length > 0 ? ` Policies in this result: ${summary.policiesInResult.join(", ")}.` : ""}
      </p>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {cards.map(([label, value]) => (
          <div key={String(label)} className="rounded-xl border border-border bg-card p-3">
            <p className="text-xs text-muted">{label}</p>
            <p className="mt-1 text-xl font-medium">{value}</p>
          </div>
        ))}
      </div>
      {summary.availableModelVersions.length > 0 ? (
        <p className="text-xs text-muted">
          Versions: {summary.availableModelVersions.map((item) => `${item.modelName} ${item.modelVersion} ${item.predictionRole}`).join(" · ")}
        </p>
      ) : null}
    </section>
  );
}

function FixtureCard({ fixture }: { fixture: PredictionFixtureGroup }) {
  const score =
    fixture.evaluationStatus === "evaluated" && fixture.actualResult
      ? `${fixture.actualResult.homeGoals}–${fixture.actualResult.awayGoals} (${fixture.actualOutcome})`
      : fixture.evaluationStatus === "not_evaluable"
        ? `Not evaluable${fixture.exclusionReason ? ` · ${fixture.exclusionReason}` : ""}`
        : "Pending result";
  return (
    <article className="rounded-xl border border-border">
      <details>
        <summary className="cursor-pointer list-none px-3 py-3">
          <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
            <div>
              <h3 className="text-base font-medium">
                {fixture.homeTeamName} vs {fixture.awayTeamName}
              </h3>
              <p className="text-xs text-muted">
                {fixture.competitionName} · {fixture.seasonName} · {fixture.policyName}
              </p>
            </div>
            <div className="text-sm md:text-right">
              <p>{formatWarsaw(fixture.kickoffTime)}</p>
              <p className="text-xs text-muted">
                {fixture.matchStatus} · {score}
              </p>
            </div>
          </div>
          <p className="mt-2 text-xs text-muted">
            {fixture.predictionCount} predictions · {fixture.activeModelCount} active · freshness {fixture.dataFreshness ?? "—"} ·{" "}
            {fixture.supersessionStatus.split("_").join(" ")}
          </p>
        </summary>
        <div className="border-t border-border px-3 py-3">
          {fixture.predictions.length === 0 ? <p className="text-sm text-muted">No prediction rows are stored for this kickoff.</p> : null}
          {fixture.predictions.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <thead className="text-muted">
                  <tr>
                    <th className="px-2 py-1 font-medium">Model</th>
                    <th className="px-2 py-1 font-medium">Home</th>
                    <th className="px-2 py-1 font-medium">Draw</th>
                    <th className="px-2 py-1 font-medium">Away</th>
                    <th className="px-2 py-1 font-medium">Role</th>
                    <th className="px-2 py-1 font-medium">Argmax</th>
                    <th className="px-2 py-1 font-medium">Log loss</th>
                    <th className="px-2 py-1 font-medium">Brier</th>
                  </tr>
                </thead>
                <tbody>
                  {fixture.predictions.map((prediction) => (
                    <PredictionRow key={prediction.id} prediction={prediction} fixture={fixture} />
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {fixture.missingModelVersions.length > 0 ? (
            <p className="mt-2 text-xs text-muted">Not stored: {fixture.missingModelVersions.join(", ")}</p>
          ) : null}
        </div>
      </details>
    </article>
  );
}

function PredictionRow({ prediction, fixture }: { prediction: PredictionSummary; fixture: PredictionFixtureGroup }) {
  const scored = fixture.comparison.find(
    (item) =>
      item.modelName === prediction.modelName &&
      item.modelVersion === prediction.modelVersion &&
      item.createdAt === prediction.createdAt &&
      item.predictionRole === prediction.predictionRole,
  );
  return (
    <tr className={`border-t border-border ${prediction.matchesActiveFilter === false ? "text-muted" : ""}`}>
      <td className="px-2 py-1">
        {prediction.modelName} {prediction.modelVersion}
        <span className="block text-xs text-muted">
          {prediction.recordStatus} · {prediction.actualLeadHours.toFixed(1)}h · {prediction.freshnessStatus}
          {prediction.matchesActiveFilter === false ? " · outside filter" : ""}
        </span>
      </td>
      <td className="px-2 py-1 font-mono">{percent(prediction.homeWinProbability)}</td>
      <td className="px-2 py-1 font-mono">{percent(prediction.drawProbability)}</td>
      <td className="px-2 py-1 font-mono">{percent(prediction.awayWinProbability)}</td>
      <td className="px-2 py-1">{prediction.predictionRole}</td>
      <td className="px-2 py-1">
        {scored ? `${scored.argmax ?? "—"}${scored.correct === null ? "" : scored.correct ? " correct" : " missed"}` : "—"}
      </td>
      <td className="px-2 py-1">{scored?.logLoss === null || scored?.logLoss === undefined ? "—" : scored.logLoss.toFixed(3)}</td>
      <td className="px-2 py-1">{scored?.brierScore === null || scored?.brierScore === undefined ? "—" : scored.brierScore.toFixed(3)}</td>
    </tr>
  );
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function readView(value: string | null): PredictionView {
  if (value === "results" || value === "all" || value === "upcoming") return value;
  return "upcoming";
}

function readPageSize(value: string | null): number {
  const parsed = Number(value);
  return PAGE_SIZES.includes(parsed as (typeof PAGE_SIZES)[number]) ? parsed : 20;
}

function positiveInteger(value: string | null, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
