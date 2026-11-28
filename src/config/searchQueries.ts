export interface SearchQueryConfig {
  name: string;
  keywords: string;
  location: string;
  remoteOnly?: boolean;
  /** Filtro de tempo do LinkedIn em segundos (ex: r86400 = 24h, r604800 = 7 dias) */
  timePostedSeconds?: number;
}

export const SEARCH_QUERIES: SearchQueryConfig[] = [
  {
    name: 'dotnet-backend-remoto',
    keywords: '".NET" OR "C#" Backend',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 604800,
  },
  {
    name: 'dotnet-software-engineer-remoto',
    keywords: '"C#" OR ".NET" "Software Engineer" OR "Engenheiro de Software" OR "Desenvolvedor"',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 604800,
  },
];

export function buildLinkedInSearchUrl(query: SearchQueryConfig, pageIndex = 0): string {
  const params = new URLSearchParams({
    keywords: query.keywords,
    location: query.location,
    f_AL: 'true', // Easy Apply somente
    start: String(pageIndex * 25),
  });
  if (query.remoteOnly) {
    params.set('f_WT', '2'); // Remoto
  }
  if (query.timePostedSeconds) {
    params.set('f_TPR', `r${query.timePostedSeconds}`);
  }
  return `https://www.linkedin.com/jobs/search/?${params.toString()}`;
}
