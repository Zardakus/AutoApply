export interface SearchQueryConfig {
  name: string;
  keywords: string;
  location: string;
  remoteOnly?: boolean;
  /** Quando false, remove f_AL=true para coletar vagas com candidatura externa (Greenhouse, Lever, Gupy, etc.). */
  easyApplyOnly?: boolean;
  /** Filtro de tempo do LinkedIn em segundos (ex: r86400 = 24h, r604800 = 7 dias, r2592000 = 30 dias) */
  timePostedSeconds?: number;
}

export const SEARCH_QUERIES: SearchQueryConfig[] = [
  {
    name: 'desenvolvedor-dotnet-remoto-7d',
    keywords: 'Desenvolvedor .NET C#',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 604800,
  },
  {
    name: 'dotnet-backend-remoto-7d',
    keywords: '".NET" Backend',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 604800,
  },
  {
    name: 'csharp-developer-remoto-7d',
    keywords: '"C#" Developer',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 604800,
  },
  {
    name: 'engenheiro-software-dotnet-remoto-30d',
    keywords: 'Engenheiro de Software .NET C#',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 2592000,
  },
  {
    name: 'aspnet-core-remoto-30d',
    keywords: '"ASP.NET" OR ".NET Core" OR ".NET 8"',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 2592000,
  },
  {
    name: 'fullstack-dotnet-blazor-angular-remoto-30d',
    keywords: '.NET Blazor OR Angular',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 2592000,
  },
  {
    name: 'dotnet-goiania-hibrido-presencial-30d',
    keywords: '.NET OR C# Desenvolvedor',
    location: 'Goiânia, Goiás, Brasil',
    remoteOnly: false,
    timePostedSeconds: 2592000,
  },
  {
    name: 'dotnet-junior-mid-senior-english-remote-7d',
    keywords: '".NET Developer" OR "C# Developer" OR ".NET Software Engineer"',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 604800,
  },
  {
    name: 'dotnet-latam-remote-30d',
    keywords: '(".NET" OR "C#") AND ("LATAM" OR "USD" OR "International" OR "English")',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 2592000,
  },
  {
    name: 'dotnet-junior-home-office-30d',
    keywords: '"Junior .NET" OR "Desenvolvedor .NET Júnior" OR "C# Junior"',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 2592000,
  },
  {
    name: 'desenvolvedor-csharp-pleno-senior-7d',
    keywords: 'Desenvolvedor C# Pleno OR Sênior',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 604800,
  },
  {
    name: 'desenvolvedor-fullstack-dotnet-7d',
    keywords: 'Desenvolvedor Full Stack .NET',
    location: 'Brasil',
    remoteOnly: true,
    timePostedSeconds: 604800,
  },
  {
    name: 'dotnet-latam-easy-apply-7d',
    keywords: '".NET" OR "C#" Developer',
    location: 'Latin America',
    remoteOnly: true,
    timePostedSeconds: 604800,
  },
  {
    name: 'software-engineer-csharp-latam-30d',
    keywords: '"Software Engineer" ("C#" OR ".NET")',
    location: 'Latin America',
    remoteOnly: true,
    timePostedSeconds: 2592000,
  },
  {
    name: 'fullstack-dotnet-latam-30d',
    keywords: '"Full Stack" (".NET" OR "C#")',
    location: 'Latin America',
    remoteOnly: true,
    timePostedSeconds: 2592000,
  },
  {
    name: 'backend-dotnet-south-america-30d',
    keywords: '"Backend" (".NET" OR "C#")',
    location: 'South America',
    remoteOnly: true,
    timePostedSeconds: 2592000,
  },
];

/**
 * Buscas para o Radar de Vagas Externas (sem filtro Easy Apply):
 * captura vagas hospedadas em Greenhouse, Lever, Gupy, Ashby, Workday e portais próprios.
 */
export const EXTERNAL_SEARCH_QUERIES: SearchQueryConfig[] = [
  {
    name: 'external-dotnet-csharp-remoto-7d',
    keywords: 'Desenvolvedor .NET C#',
    location: 'Brasil',
    remoteOnly: true,
    easyApplyOnly: false,
    timePostedSeconds: 604800,
  },
  {
    name: 'external-dotnet-engineer-english-7d',
    keywords: '".NET Developer" OR "C# Developer" OR ".NET Engineer"',
    location: 'Brasil',
    remoteOnly: true,
    easyApplyOnly: false,
    timePostedSeconds: 604800,
  },
  {
    name: 'external-dotnet-backend-30d',
    keywords: '".NET" Backend OR "ASP.NET Core"',
    location: 'Brasil',
    remoteOnly: true,
    easyApplyOnly: false,
    timePostedSeconds: 2592000,
  },
  {
    name: 'external-dotnet-latam-usd-30d',
    keywords: '(".NET" OR "C#") AND ("LATAM" OR "USD" OR "International" OR "Remote")',
    location: 'Brasil',
    remoteOnly: true,
    easyApplyOnly: false,
    timePostedSeconds: 2592000,
  },
];

export function buildLinkedInSearchUrl(query: SearchQueryConfig, pageIndex = 0): string {
  const params = new URLSearchParams({
    keywords: query.keywords,
    location: query.location,
    start: String(pageIndex * 25),
  });
  if (query.easyApplyOnly !== false) {
    params.set('f_AL', 'true'); // Easy Apply somente
  }
  if (query.remoteOnly) {
    params.set('f_WT', '2'); // Remoto
  }
  if (query.timePostedSeconds) {
    params.set('f_TPR', `r${query.timePostedSeconds}`);
  }
  return `https://www.linkedin.com/jobs/search/?${params.toString()}`;
}
