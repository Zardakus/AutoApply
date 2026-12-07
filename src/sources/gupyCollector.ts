import {
  fetchTextWithTimeout,
  isRelevantDotNetJob,
  stripHtmlToText,
  type ExternalSourceJob,
} from './types.js';

interface GupyPortalJob {
  id: number;
  name: string;
  description?: string;
  careerPageName?: string;
  workplaceType?: string;
  city?: string;
  state?: string;
  jobUrl?: string;
}

const GUPY_SEARCH_TERMS = ['.net', 'c#', 'dotnet'];

/**
 * Extrai os objetos JSON de vagas embutidos no SSR de https://portal.gupy.io/job-search/...
 */
function parseGupyPortalJobsFromHtml(html: string): GupyPortalJob[] {
  const jobs: GupyPortalJob[] = [];
  const seenIds = new Set<number>();

  // Localiza cada ocorrência de {"id":12345,"name":... até o fechamento balanceado do objeto JSON
  const startRegex = /\{"id":(\d+),"name":"/g;
  let match: RegExpExecArray | null;
  while ((match = startRegex.exec(html)) !== null) {
    const startIdx = match.index;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let endIdx = -1;

    for (let i = startIdx; i < html.length && i < startIdx + 25_000; i++) {
      const ch = html[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          endIdx = i + 1;
          break;
        }
      }
    }

    if (endIdx <= startIdx) continue;
    try {
      const parsed = JSON.parse(html.slice(startIdx, endIdx)) as GupyPortalJob;
      if (
        typeof parsed.id === 'number' &&
        typeof parsed.name === 'string' &&
        typeof parsed.jobUrl === 'string' &&
        parsed.jobUrl.includes('gupy.io') &&
        !seenIds.has(parsed.id)
      ) {
        seenIds.add(parsed.id);
        jobs.push(parsed);
      }
    } catch {
      // Ignora trecho JSON truncado ou não relacionado
    }
  }

  return jobs;
}

/**
 * Enriquecimento opcional da vaga Gupy lendo __NEXT_DATA__ da página da empresa
 * (recupera prerequisites, responsibilities e nome real da empresa quando careerPageName vier genérico).
 */
async function fetchGupyJobDetail(
  jobUrl: string
): Promise<{ company: string | null; description: string | null }> {
  const html = await fetchTextWithTimeout(jobUrl, { accept: 'text/html', timeoutMs: 12_000 });
  if (!html) return { company: null, description: null };

  const nextMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!nextMatch?.[1]) return { company: null, description: null };

  try {
    const data = JSON.parse(nextMatch[1]) as {
      props?: {
        pageProps?: {
          job?: {
            description?: string;
            responsibilities?: string;
            prerequisites?: string;
            careerPage?: { name?: string };
            company?: { name?: string };
          };
        };
      };
    };
    const job = data.props?.pageProps?.job;
    if (!job) return { company: null, description: null };

    const company = job.careerPage?.name?.trim() || job.company?.name?.trim() || null;
    const parts = [job.description, job.responsibilities, job.prerequisites]
      .filter(Boolean)
      .map((p) => stripHtmlToText(p));
    const description = parts.join('\n\n').trim() || null;
    return { company, description };
  } catch {
    return { company: null, description: null };
  }
}

export async function collectGupyJobs(limit = 25): Promise<ExternalSourceJob[]> {
  const collected: ExternalSourceJob[] = [];
  const seenIds = new Set<number>();

  for (const term of GUPY_SEARCH_TERMS) {
    if (collected.length >= limit) break;
    const searchUrl = `https://portal.gupy.io/job-search/term=${encodeURIComponent(term)}&workplaceTypes[]=remote`;
    const html = await fetchTextWithTimeout(searchUrl, { accept: 'text/html' });
    if (!html) continue;

    const rawJobs = parseGupyPortalJobsFromHtml(html);
    for (const item of rawJobs) {
      if (collected.length >= limit) break;
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);

      // Mantém somente vagas remotas
      if (item.workplaceType && item.workplaceType !== 'remote') continue;

      const baseDesc = stripHtmlToText(item.description ?? '');
      if (!isRelevantDotNetJob(item.name, baseDesc)) continue;

      const cleanUrl = (item.jobUrl ?? '').trim();
      if (!cleanUrl) continue;

      // Enriquecimento com __NEXT_DATA__ da vaga para pegar empresa real + requisitos completos
      const detail = await fetchGupyJobDetail(cleanUrl);
      const company = detail.company || item.careerPageName?.trim() || 'Empresa via Gupy';
      const fullDescription =
        detail.description && detail.description.length > baseDesc.length
          ? detail.description
          : baseDesc;

      if (fullDescription.length < 60) continue;

      const location =
        item.city && item.state
          ? `Remoto (${item.city} - ${item.state})`
          : 'Remoto (Brasil)';

      collected.push({
        externalId: `gupy:${item.id}`,
        source: 'gupy',
        title: item.name.trim(),
        company,
        location,
        url: cleanUrl,
        externalApplyUrl: cleanUrl,
        atsPlatform: 'gupy',
        description: fullDescription.slice(0, 12_000),
      });
    }
  }

  return collected;
}
