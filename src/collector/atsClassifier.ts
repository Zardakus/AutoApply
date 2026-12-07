import type { AtsPlatform } from '../db/jobRepository.js';

const ATS_URL_PATTERNS: Array<{ platform: AtsPlatform; regex: RegExp }> = [
  { platform: 'greenhouse', regex: /https?:\/\/[^\s"'<>]*greenhouse\.io[^\s"'<>]*/i },
  { platform: 'lever', regex: /https?:\/\/[^\s"'<>]*lever\.co[^\s"'<>]*/i },
  { platform: 'inhire', regex: /https?:\/\/[^\s"'<>]*inhire\.app[^\s"'<>]*/i },
  { platform: 'gupy', regex: /https?:\/\/[^\s"'<>]*gupy\.io[^\s"'<>]*/i },
  { platform: 'ashby', regex: /https?:\/\/[^\s"'<>]*(?:ashbyhq\.com|ashby_jid=)[^\s"'<>]*/i },
  { platform: 'workday', regex: /https?:\/\/[^\s"'<>]*(?:myworkdayjobs\.com|workday\.com)[^\s"'<>]*/i },
  { platform: 'smartrecruiters', regex: /https?:\/\/[^\s"'<>]*smartrecruiters\.com[^\s"'<>]*/i },
];

/**
 * Desempacota redirecionamentos do LinkedIn (ex.: /redir/redirect?url=https%3A%2F%2Fboards.greenhouse.io...)
 * para obter a URL real do portal de candidatura externa.
 */
export function normalizeExternalApplyUrl(rawHref: string | null | undefined): string | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('javascript:') || trimmed === '#') return null;

  try {
    const parsed = new URL(trimmed, 'https://www.linkedin.com');
    const embedded =
      parsed.searchParams.get('url') ??
      parsed.searchParams.get('offsiteApplyUrl') ??
      parsed.searchParams.get('applyUrl');
    if (embedded && /^https?:\/\//i.test(embedded)) {
      return embedded;
    }
    if (/linkedin\.com$/i.test(parsed.hostname) || parsed.hostname.endsWith('.linkedin.com')) {
      // Link interno do LinkedIn sem parâmetro de destino externo explícito
      return null;
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // URL inválida
  }

  return null;
}

/**
 * Procura URLs explícitas de portais ATS dentro da descrição da vaga.
 */
export function extractAtsUrlFromDescription(description: string): string | null {
  for (const { regex } of ATS_URL_PATTERNS) {
    const match = description.match(regex);
    if (match?.[0]) {
      return match[0].replace(/[),.;]+$/, '');
    }
  }
  return null;
}

/**
 * Classifica a plataforma ATS (Greenhouse, Lever, Gupy, Ashby, Workday, SmartRecruiters ou Other)
 * usando primeiro a URL externa real e depois pistas textuais na descrição.
 */
export function classifyAtsPlatform(
  externalApplyUrl: string | null,
  description: string
): AtsPlatform {
  const url = (externalApplyUrl ?? '').toLowerCase();
  if (url) {
    if (url.includes('greenhouse.io')) return 'greenhouse';
    if (url.includes('lever.co')) return 'lever';
    if (url.includes('inhire.app')) return 'inhire';
    if (url.includes('gupy.io')) return 'gupy';
    if (url.includes('ashbyhq.com') || url.includes('ashby_jid=')) return 'ashby';
    if (url.includes('myworkdayjobs.com') || url.includes('workday.com')) return 'workday';
    if (url.includes('smartrecruiters.com')) return 'smartrecruiters';
  }

  const desc = description.toLowerCase();
  if (desc.includes('greenhouse.io') || /\bgreenhouse\b/.test(desc)) return 'greenhouse';
  if (desc.includes('lever.co')) return 'lever';
  if (desc.includes('inhire.app')) return 'inhire';
  if (desc.includes('gupy.io') || /\bgupy\b/.test(desc)) return 'gupy';
  if (desc.includes('ashbyhq.com')) return 'ashby';
  if (desc.includes('myworkdayjobs.com') || /\bworkday\b/.test(desc)) return 'workday';
  if (desc.includes('smartrecruiters.com') || /\bsmartrecruiters\b/.test(desc)) return 'smartrecruiters';

  return 'other';
}
