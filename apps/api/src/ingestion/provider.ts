export interface DataProvider {
  readonly identifier: string;
  readonly displayName: string;
  readonly capabilities: {
    competitions: boolean;
    seasons: boolean;
    teams: boolean;
    matches: boolean;
  };
}

export interface MatchFetchRequest {
  seasonExternalId: string;
  maxPerPage?: number;
}

export interface MatchFetchProvider extends DataProvider {
  fetchMatches(request: MatchFetchRequest): Promise<{
    matches: unknown[];
    fetchedAt: string;
    pages: number;
    pagesExpected?: number | null;
    providerTotalResults?: number | null;
  }>;
}
