import type { AtsPlatform, JobSource } from '../db/jobRepository.js';

export interface ExternalSourceJob {
  /** Identificador único prefixado pela fonte (ex.: gupy:12974098, programathor:33952). */
  externalId: string;
  source: JobSource;
  title: string;
  company: string;
  location: string | null;
  /** URL original do anúncio no portal de origem. */
  url: string;
  /** URL direta de candidatura externa (quando diferente ou já conhecida). */
  externalApplyUrl: string | null;
  atsPlatform?: AtsPlatform;
  description: string;
}

export const SOURCE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Converte HTML bruto (de APIs/SSR de portais) em texto limpo legível pela triagem da LLM.
 */
export function stripHtmlToText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h1|h2|h3|h4|h5|h6|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * Garante que a vaga externa realmente menciona a stack principal (.NET / C# / ASP.NET / Blazor / Entity Framework)
 * antes de enviá-la ao banco e à fila de Batch Matching, evitando ruído de portais genéricos.
 */
export function isRelevantDotNetJob(title: string, description: string, tags: string[] = []): boolean {
  const combined = `${title}\n${tags.join(' ')}\n${description}`;
  const hasDotNetSignal =
    /(?:^|[\s(/,;|+\-])(\.net(?:\s*(?:core|framework|\d+))?|dotnet|c#|c-sharp|csharp|asp\.net|entity\s+framework|blazor|xamarin|maui)(?:$|[\s)/,.;:|+\-])/i.test(
      combined
    );
  if (!hasDotNetSignal) return false;

  // Evita falso positivo de domínios ".net" em textos não técnicos (ex.: "Tarantula.net" sem C#/ASP.NET)
  const titleOrTagsHasTech =
    /(?:^|[\s(/,;|+\-])(\.net(?:\s*(?:core|framework|\d+))?|dotnet|c#|csharp|asp\.net|blazor|backend|back-end|full[\s-]?stack|software\s+engineer|desenvolvedor|developer|arquiteto|engenheiro)(?:$|[\s)/,.;:|+\-])/i.test(
      `${title} ${tags.join(' ')}`
    );
  if (!titleOrTagsHasTech) return false;

  // Descarta explicitamente estágio / jovem aprendiz / game Unity sem backend .NET
  if (/\b(est[áa]gio|estagi[áa]ri[oa]|intern\b|internship|aprendiz)\b/i.test(title)) {
    return false;
  }

  return true;
}

/**
 * Verifica se uma vaga internacional remota aceita candidatos do Brasil / LATAM / Worldwide.
 * Descarta vagas restritas exclusivamente a EUA, Canadá, Europa ou Índia.
 */
export function isEligibleForBrazilRemote(
  locations: string[] | string | null | undefined
): boolean {
  if (!locations) return true;
  const list = Array.isArray(locations) ? locations : [locations];
  const cleaned = list.map((s) => s.trim()).filter(Boolean);
  if (cleaned.length === 0) return true;

  const joined = cleaned.join(' | ').toLowerCase();

  // Aceita explicitamente Brasil, América Latina, Américas ou remoto global
  if (
    /\b(brazil|brasil|latam|latin\s*america|south\s*america|am[eé]rica\s*latina|worldwide|anywhere|global|americas|remote\s*-\s*global)\b/i.test(
      joined
    )
  ) {
    return true;
  }

  // Se restringe explicitamente a países/regiões que não incluem Brasil, descarta
  if (
    /\b(usa|united states|us only|u\.s\.|canada|uk|united kingdom|europe|emea|germany|france|spain|poland|india|australia|singapore|mexico|argentina|colombia|philippines|apac)\b/i.test(
      joined
    )
  ) {
    return false;
  }

  return true;
}

export async function fetchTextWithTimeout(
  url: string,
  options?: { accept?: string; timeoutMs?: number }
): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': SOURCE_USER_AGENT,
        Accept: options?.accept ?? 'application/json, text/html, */*',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
      },
      signal: AbortSignal.timeout(options?.timeoutMs ?? 15_000),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}
