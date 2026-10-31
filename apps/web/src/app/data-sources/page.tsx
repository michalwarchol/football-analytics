"use client";

import { useQuery } from "@tanstack/react-query";
import type { DataSourceSummary, IngestionRunSummary, Page } from "@football-analytics/shared";
import { EmptyState, ErrorState, LoadingState } from "@/components/states";
import { apiGet } from "@/lib/api";
import { formatUtc } from "@/lib/format";

export default function DataSourcesPage() {
  const sources = useQuery({
    queryKey: ["data-sources"],
    queryFn: () => apiGet<DataSourceSummary[]>("/api/data-sources"),
  });
  const runs = useQuery({
    queryKey: ["ingestion-runs"],
    queryFn: () => apiGet<Page<IngestionRunSummary>>("/api/ingestion-runs?page=1&pageSize=20"),
  });

  if (sources.isPending || runs.isPending) {
    return <LoadingState label="Loading data sources…" />;
  }
  if (sources.isError || runs.isError) {
    return (
      <ErrorState
        message={
          (sources.error instanceof Error && sources.error.message) ||
          (runs.error instanceof Error && runs.error.message) ||
          "Data sources could not be loaded."
        }
      />
    );
  }

  return (
    <div className="space-y-6">
      {sources.data.length === 0 ? <EmptyState message="No data providers are registered. Run the database seed." /> : null}
      <div className="grid gap-3">
        {sources.data.map((source) => (
          <article key={source.id} className="rounded-xl border border-border bg-card p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-lg font-medium">{source.name}</h2>
              <code className="text-xs text-muted">{source.identifier}</code>
            </div>
            <p className="mt-2 text-sm text-muted">{source.description}</p>
            <p className="mt-3 text-sm">
              {source.ingestionRunCount} ingestion run{source.ingestionRunCount === 1 ? "" : "s"}
              {source.lastRun ? ` · last status ${source.lastRun.status}` : ""}
            </p>
          </article>
        ))}
      </div>
      <section>
        <h2 className="mb-3 text-lg font-medium">Ingestion history</h2>
        {runs.data.total === 0 ? <EmptyState message="No imports have been recorded." /> : null}
        {runs.data.total > 0 ? (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-card text-muted">
                <tr>
                  <th className="px-3 py-2 font-medium">Started</th>
                  <th className="px-3 py-2 font-medium">Source</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Inserted</th>
                  <th className="px-3 py-2 font-medium">Updated</th>
                  <th className="px-3 py-2 font-medium">Skipped</th>
                  <th className="px-3 py-2 font-medium">Failed</th>
                </tr>
              </thead>
              <tbody>
                {runs.data.data.map((run) => (
                  <tr key={run.id} className="border-t border-border">
                    <td className="px-3 py-2 whitespace-nowrap">{formatUtc(run.startedAt)} UTC</td>
                    <td className="px-3 py-2">{run.dataSourceName}</td>
                    <td className="px-3 py-2">{run.status}</td>
                    <td className="px-3 py-2 font-mono">{run.insertedRecords}</td>
                    <td className="px-3 py-2 font-mono">{run.updatedRecords}</td>
                    <td className="px-3 py-2 font-mono">{run.skippedRecords}</td>
                    <td className="px-3 py-2 font-mono">{run.failedRecords}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </div>
  );
}
