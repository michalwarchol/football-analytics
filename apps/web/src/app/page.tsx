"use client";

import { useQuery } from "@tanstack/react-query";
import type { CompetitionSummary, DataSourceSummary, OverviewStatistics } from "@football-analytics/shared";
import { ErrorState, LoadingState } from "@/components/states";
import { apiGet } from "@/lib/api";
import { formatUtc } from "@/lib/format";

export default function DashboardPage() {
  const overview = useQuery({
    queryKey: ["overview"],
    queryFn: () => apiGet<OverviewStatistics>("/api/statistics/overview"),
  });
  const competitions = useQuery({
    queryKey: ["competitions"],
    queryFn: () => apiGet<CompetitionSummary[]>("/api/competitions"),
  });
  const sources = useQuery({
    queryKey: ["data-sources"],
    queryFn: () => apiGet<DataSourceSummary[]>("/api/data-sources"),
  });

  if (overview.isPending || competitions.isPending || sources.isPending) {
    return <LoadingState label="Loading database counts…" />;
  }
  if (overview.isError || competitions.isError || sources.isError) {
    const message =
      (overview.error instanceof Error && overview.error.message) ||
      (competitions.error instanceof Error && competitions.error.message) ||
      (sources.error instanceof Error && sources.error.message) ||
      "The dashboard could not load.";
    return <ErrorState message={message} />;
  }

  const stats = overview.data;
  const cards = [
    ["Matches", stats.matches],
    ["Finished", stats.finishedMatches],
    ["Upcoming", stats.upcomingMatches],
    ["Teams", stats.teams],
    ["Competitions", stats.competitions],
    ["Seasons", stats.seasons],
    ["Odds snapshots", stats.oddsSnapshots],
  ] as const;
  const seasons = competitions.data.flatMap((competition) =>
    competition.seasons.map((season) => `${competition.name} ${season.name}`),
  );

  return (
    <div className="space-y-6">
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {cards.map(([label, value]) => (
          <article key={label} className="rounded-xl border border-border bg-card px-4 py-4">
            <p className="text-sm text-muted">{label}</p>
            <p className="mt-2 font-mono text-3xl">{value}</p>
          </article>
        ))}
      </section>
      <section className="grid gap-4 lg:grid-cols-2">
        <article className="rounded-xl border border-border bg-card p-4">
          <h2 className="text-lg font-medium">Seasons in the database</h2>
          {seasons.length === 0 ? (
            <p className="mt-3 text-sm text-muted">No seasons have been imported yet.</p>
          ) : (
            <ul className="mt-3 space-y-2 text-sm">
              {seasons.map((season) => (
                <li key={season}>{season}</li>
              ))}
            </ul>
          )}
        </article>
        <article className="rounded-xl border border-border bg-card p-4">
          <h2 className="text-lg font-medium">Latest successful ingestion</h2>
          {stats.lastSuccessfulIngestion ? (
            <div className="mt-3 space-y-2 text-sm">
              <p>{stats.lastSuccessfulIngestion.dataSourceName}</p>
              <p className="text-muted">
                {stats.lastSuccessfulIngestion.completedAt
                  ? `${formatUtc(stats.lastSuccessfulIngestion.completedAt)} UTC`
                  : "Completion time was not recorded"}
              </p>
              <p className="text-muted">
                {sources.data.find((source) => source.identifier === stats.lastSuccessfulIngestion?.dataSourceIdentifier)
                  ?.description}
              </p>
            </div>
          ) : (
            <p className="mt-3 text-sm text-muted">No successful import has been recorded.</p>
          )}
        </article>
      </section>
    </div>
  );
}
