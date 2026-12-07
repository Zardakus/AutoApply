import { classifyAtsPlatform, extractAtsUrlFromDescription } from '../collector/atsClassifier.js';
import {
  fetchTextWithTimeout,
  isRelevantDotNetJob,
  stripHtmlToText,
  type ExternalSourceJob,
} from './types.js';

const PROGRAMATHOR_LIST_URLS = [
  'https://programathor.com.br/jobs-c-sharp/remoto',
  'https://programathor.com.br/jobs-net-core/remoto',
];

function extractMetaContent(html: string, property: string): string | null {
  const regex = new RegExp(
    `<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']+)["']`,
    'i'
  );
  const match = html.match(regex);
  return match?.[1] ? stripHtmlToText(match[1]) : null;
}

export async function collectProgramathorJobs(limit = 15): Promise<ExternalSourceJob[]> {
  const slugSet = new Set<string>();

  for (const listUrl of PROGRAMATHOR_LIST_URLS) {
    const html = await fetchTextWithTimeout(listUrl, { accept: 'text/html' });
    if (!html) continue;
    for (const match of html.matchAll(/href="(\/jobs\/\d+-[^"?#]+)"/g)) {
      if (match[1]) slugSet.add(match[1]);
    }
  }

  const results: ExternalSourceJob[] = [];
  for (const slug of slugSet) {
    if (results.length >= limit) break;
    const idMatch = slug.match(/\/jobs\/(\d+)-/);
    if (!idMatch?.[1]) continue;
    const jobId = idMatch[1];
    const url = `https://programathor.com.br${slug}`;

    const html = await fetchTextWithTimeout(url, { accept: 'text/html', timeoutMs: 12_000 });
    if (!html) continue;

    // Pula vagas marcadas como encerradas/vencidas
    if (/vaga\s+vencida|vaga\s+encerrada|esta\s+vaga\s+n[ãa]o\s+est[áa]\s+mais/i.test(html)) {
      continue;
    }

    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const title = stripHtmlToText(h1Match?.[1] ?? extractMetaContent(html, 'og:title') ?? '');
    if (!title) continue;

    // Extrai bloco principal de conteúdo da vaga
    const contentMatch =
      html.match(/<div[^>]*class="[^"]*line-height-2-4[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<div[^>]*class="[^"]*text-center/i) ??
      html.match(/<div[^>]*class="[^"]*wrapper-content-job-show[^"]*"[^>]*>([\s\S]*?)<\/section>/i);

    const rawBody = contentMatch?.[1] ?? html;
    const description = stripHtmlToText(rawBody).slice(0, 12_000);
    if (!description || description.length < 80) continue;

    if (!isRelevantDotNetJob(title, description)) continue;

    // Tenta identificar nome da empresa (Programathor muitas vezes usa empresa confidencial/verificada)
    const companyMatch = html.match(/<h3[^>]*class="[^"]*text-bold[^"]*"[^>]*>([\s\S]*?)<\/h3>/i);
    const company = stripHtmlToText(companyMatch?.[1] ?? '') || 'Empresa via Programathor';

    const atsUrlInDesc = extractAtsUrlFromDescription(description);
    const externalApplyUrl = atsUrlInDesc ?? url;
    const atsPlatform = classifyAtsPlatform(externalApplyUrl, description);

    results.push({
      externalId: `programathor:${jobId}`,
      source: 'programathor',
      title,
      company,
      location: /usd/i.test(`${title} ${description}`) ? 'Remoto (Internacional / USD)' : 'Remoto (Brasil)',
      url,
      externalApplyUrl,
      atsPlatform,
      description,
    });
  }

  return results;
}
