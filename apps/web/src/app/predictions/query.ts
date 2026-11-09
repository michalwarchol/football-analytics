export const PREDICTION_VIEWS = ["upcoming", "results", "all"] as const;
export const PAGE_SIZES = [10, 20, 50] as const;

export type PredictionView = (typeof PREDICTION_VIEWS)[number];
export type PageSize = (typeof PAGE_SIZES)[number];

export function defaultSort(view: PredictionView): "kickoff_asc" | "kickoff_desc" {
  return view === "upcoming" ? "kickoff_asc" : "kickoff_desc";
}

export function paginationLabel(page: number, pageSize: number, total: number): string {
  if (total === 0) return "Showing 0 fixtures";
  const start = (page - 1) * pageSize + 1;
  if (start > total) return `Showing 0 of ${total} fixtures`;
  const end = Math.min(page * pageSize, total);
  return `Showing ${start}–${end} of ${total} fixtures`;
}

export function turnPage(page: number, totalPages: number, direction: "next" | "previous"): number {
  if (totalPages === 0) return 1;
  if (direction === "next") return Math.min(totalPages, page + 1);
  return Math.max(1, page - 1);
}

export function changePageSize(pageSize: number): { page: number; pageSize: PageSize } {
  if (!PAGE_SIZES.includes(pageSize as PageSize)) {
    throw new Error("Page size must be 10, 20, or 50.");
  }
  return { page: 1, pageSize: pageSize as PageSize };
}

export function buildPredictionSearch(input: {
  view: PredictionView;
  page: number;
  pageSize: number;
  competitionId?: string;
  from?: string;
  to?: string;
  matchStatus?: string;
  policy?: string;
  model?: string;
  modelVersion?: string;
  role?: string;
  sort?: string;
}): string {
  const params = new URLSearchParams();
  params.set("view", input.view);
  params.set("page", String(input.page));
  params.set("pageSize", String(input.pageSize));
  if (input.policy) params.set("policy", input.policy);
  if (input.competitionId) params.set("competitionId", input.competitionId);
  if (input.from) params.set("from", input.from);
  if (input.to) params.set("to", input.to);
  if (input.matchStatus) params.set("matchStatus", input.matchStatus);
  if (input.model) params.set("model", input.model);
  if (input.modelVersion) params.set("modelVersion", input.modelVersion);
  if (input.role) params.set("role", input.role);
  if (input.sort) params.set("sort", input.sort);
  return params.toString();
}
