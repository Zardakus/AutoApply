import { z } from 'zod';
import type { CandidateProfile, JobLanguage } from '../config/profile.js';
import { callGeminiJson } from './llmClient.js';
import { buildBatchMatchPrompt, buildMatchPrompt } from './prompt.js';

export const MatchResultSchema = z.object({
  score: z.number().int().min(0).max(100),
  matchedSkills: z.array(z.string()),
  missingSkills: z.array(z.string()),
  reason: z.string().transform((s) => s.slice(0, 300)),
});

export const BatchMatchResultSchema = z.object({
  results: z.array(
    MatchResultSchema.extend({
      jobId: z.coerce.number().int(),
    })
  ),
});

export type MatchResult = z.infer<typeof MatchResultSchema>;

export interface JobInput {
  title: string;
  company: string;
  location: string | null;
  description: string;
}

const JUNIOR_REGEX = /\b(jr\.?|j[uú]nior|entry[-\s]?level)\b/i;
const MID_OR_SENIOR_REGEX =
  /\b(pleno|pl\.?|s[eê]nior|sr\.?|mid[-\s]?level|mid|lead|tech\s*lead|principal|staff|architect|arquiteto|especialista|specialist)\b/i;

export function isJuniorOnlyJob(job: JobInput): boolean {
  if (JUNIOR_REGEX.test(job.title) && !MID_OR_SENIOR_REGEX.test(job.title)) {
    return true;
  }
  if (
    !MID_OR_SENIOR_REGEX.test(job.title) &&
    /\b(n[ií]vel|senioridade)\s*:\s*j[uú]nior\b/i.test(job.description)
  ) {
    return true;
  }
  return false;
}

function hasForeignCurrencySalary(text: string): boolean {
  if (/\b(usd|us\$|u\$s|d[oó]lar(?:es)?|dollars?|eur|gbp)\b/i.test(text)) {
    return true;
  }
  // Ex: "$30/hr", "$4,000/month", "$50k" (sem "R" antes do "$")
  if (/(?<![a-zA-Z])\$\s*\d[\d,.]*\s*(?:\/\s*(?:hr|hour|mo|month|yr|year)|k\b|per\s+(?:hour|month|year))/i.test(text)) {
    return true;
  }
  return false;
}

export function detectJobLanguage(job: Pick<JobInput, 'title' | 'description'>): JobLanguage {
  const fullText = `${job.title}\n${job.description}`;
  const enMatches =
    fullText.match(
      /\b(we are|looking for|requirements|responsibilities|experience with|about the role|qualifications|join our|must have|nice to have|our team|overview of the role|you will|what you'll do|skills)\b/gi
    )?.length ?? 0;
  const ptMatches =
    fullText.match(
      /\b(requisitos|responsabilidades|experi[eê]ncia|contrata[çc][aã]o|benef[ií]cios|desej[aá]vel|sobre a vaga|atuar com|nosso time|conhecimento em|atividades)\b/gi
    )?.length ?? 0;

  if (enMatches >= 2 && enMatches > ptMatches) {
    return 'en';
  }
  if (ptMatches === 0 && /\b(developer|engineer|remote|senior|junior|full[-\s]?stack)\b/i.test(job.title) && !/[ãõçáéíóúâêô]/i.test(fullText)) {
    return 'en';
  }
  return 'pt';
}

function isOutsideBrazilJob(job: JobInput): boolean {
  const loc = (job.location ?? '').trim();
  const fullText = `${job.title}\n${job.company}\n${loc}\n${job.description}`;

  // Se menciona explicitamente R$ / CLT / FGTS / Vale Refeição sem moeda estrangeira, é vaga nacional (Brasil)
  if (
    !hasForeignCurrencySalary(fullText) &&
    /\b(clt|fgts|vale[-\s]?refei[çc][aã]o|vale[-\s]?alimenta[çc][aã]o)\b|R\$\s*\d/i.test(fullText)
  ) {
    return false;
  }

  // Localização explicitamente internacional (ignora termos genéricos como "Remoto" / "Home Office")
  if (
    loc.length > 0 &&
    !/^(remoto|remote|home\s*-?\s*office|h[ií]brido|presencial)$/i.test(loc) &&
    !/\b(brasil|brazil|goi[aá]s|goi[aâ]nia|s[aã]o\s+paulo|rio\s+de\s+janeiro|minas\s+gerais|paran[aá]|santa\s+catarina|rio\s+grande\s+do\s+sul|bahia|pernambuco|cear[aá]|distrito\s+federal|bras[ií]lia|sp|rj|mg|rs|pr|sc|ba|pe|ce|go|df)\b/i.test(
      loc
    )
  ) {
    return true;
  }

  if (
    /\b(international|global\s+organization|us[-\s]based|based\s+in\s+the\s+us|foreign\s+company|latam|latin\s+america|worldwide|empresa\s+internacional|vaga\s+internacional|fora\s+do\s+brasil|exterior)\b/i.test(
      fullText
    )
  ) {
    return true;
  }

  return detectJobLanguage(job) === 'en';
}

function isHomeOfficeJob(job: JobInput): boolean {
  const fullText = `${job.title}\n${job.location ?? ''}\n${job.description}`;
  if (/\b(100%\s*presencial|exclusivamente\s*presencial|modelo\s*:\s*presencial)\b/i.test(fullText)) {
    return false;
  }
  return /\b(remoto|remote|home\s*-?\s*office|100%\s*remoto|trabalho\s*remoto|teletrabalho)\b/i.test(
    fullText
  );
}

export function isInternationalJob(job: JobInput): boolean {
  const fullText = `${job.title}\n${job.location ?? ''}\n${job.description}`;
  return hasForeignCurrencySalary(fullText) || isOutsideBrazilJob(job);
}

const NON_SALARY_CONTEXT_REGEX =
  /\b(vale|vr|va|alimenta[çc][aã]o|refei[çc][aã]o|aux[ií]lio|benef[ií]cio|indica[çc][aã]o|headhunter|b[oô]nus|plr|ppr|cart[aã]o|gympass|wellhub|sa[úu]de|odonto|educa[çc][aã]o|curso|creche)\b/i;

/**
 * Extrai valores explícitos de salário mensal em Real (BRL) da descrição,
 * ignorando valores pequenos de benefícios (< R$ 1.500) ou contextos de VR/VA/auxílio.
 */
export function extractExplicitBrlSalaries(text: string): number[] {
  const values: number[] = [];

  // Padrão 1: "R$ 5.500", "R$ 6000", "R$ 5.200,00"
  const brlRegex = /R\$\s*(\d{1,2}(?:\.\d{3})+|\d{4,5})(?:,\d{1,2})?/gi;
  let match: RegExpExecArray | null;
  while ((match = brlRegex.exec(text)) !== null) {
    const prefix = text.slice(Math.max(0, match.index - 45), match.index);
    if (NON_SALARY_CONTEXT_REGEX.test(prefix)) continue;
    const raw = (match[1] ?? '').replace(/\./g, '');
    const num = Number(raw);
    if (!Number.isNaN(num) && num >= 1500 && num <= 60000) values.push(num);
  }

  // Padrão 2: "R$ 6k", "R$ 5.5 mil", "salário de 6 mil"
  const kRegex =
    /(?:R\$\s*|sal[aá]rio\s*(?:de|at[eé]|:)?\s*|remunera[çc][aã]o\s*(?:de|at[eé]|:)?\s*)(\d{1,2}(?:[.,]\d)?)\s*(?:k|mil)\b/gi;
  while ((match = kRegex.exec(text)) !== null) {
    const prefix = text.slice(Math.max(0, match.index - 45), match.index);
    if (NON_SALARY_CONTEXT_REGEX.test(prefix)) continue;
    const num = Number((match[1] ?? '').replace(',', '.')) * 1000;
    if (!Number.isNaN(num) && num >= 1500 && num <= 60000) values.push(num);
  }

  return values;
}

export function checkJuniorEligibility(job: JobInput): {
  isJunior: boolean;
  eligible: boolean;
  reason?: string;
} {
  if (!isJuniorOnlyJob(job)) {
    return { isJunior: false, eligible: true };
  }

  const fullText = `${job.title}\n${job.location ?? ''}\n${job.description}`;
  if (isInternationalJob(job)) {
    return {
      isJunior: true,
      eligible: true,
      reason: 'Vaga internacional / moeda estrangeira (qualquer nível de desenvolvimento permitido).',
    };
  }

  if (!isHomeOfficeJob(job)) {
    return {
      isJunior: true,
      eligible: false,
      reason: 'Descartada: vaga Júnior nacional (BRL) não é Home Office/Remoto.',
    };
  }

  const brlSalaries = extractExplicitBrlSalaries(fullText);
  if (brlSalaries.length > 0 && Math.max(...brlSalaries) < 5000) {
    return {
      isJunior: true,
      eligible: false,
      reason: `Descartada: vaga Júnior nacional Home Office informa salário explícito abaixo de R$ 5.000 (máx. R$ ${Math.max(...brlSalaries)}).`,
    };
  }

  return {
    isJunior: true,
    eligible: true,
    reason:
      brlSalaries.length > 0
        ? 'Vaga Júnior nacional Home Office com salário >= R$ 5.000.'
        : 'Vaga Júnior nacional Home Office sem salário informado — elegível com pretensão de R$ 5.000.',
  };
}

/**
 * Calcula dinamicamente a pretensão salarial mensal (BRL) conforme a vaga:
 * - Júnior nacional (Home Office): R$ 5.000 (ou teto explícito se entre 5.000 e minMonthlyBRL)
 * - Pleno / Mid / padrão (CLT): minMonthlyBRL (R$ 8.000) | PJ: R$ 9.000
 * - Sênior (CLT/padrão): R$ 9.000 | Sênior PJ / Internacional: maxMonthlyBRL (R$ 10.000)
 * - Tech Lead / Arquiteto / Especialista / Staff / Principal: maxMonthlyBRL (R$ 10.000)
 * Se a vaga informar faixa salarial em BRL que se sobreponha a [8.000, 10.000], ajusta dentro da interseção.
 */
export function resolveDesiredSalaryBRL(
  profile: CandidateProfile,
  job?: JobInput
): number {
  const min = profile.compensation.minMonthlyBRL ?? 8000;
  const max = profile.compensation.maxMonthlyBRL ?? 10000;
  const mid = Math.round(((min + max) / 2) / 500) * 500;
  const junior = profile.compensation.juniorMonthlyBRL ?? 5000;

  if (!job) {
    return Math.min(max, Math.max(min, profile.compensation.monthlyBRL));
  }

  const fullText = `${job.title}\n${job.location ?? ''}\n${job.description}`;
  const international = isInternationalJob(job);
  const brlSalaries = extractExplicitBrlSalaries(fullText);

  // Vaga Júnior nacional (BRL): envia R$ 5.000 (ou até min caso a vaga informe explícito acima de 5.000)
  if (isJuniorOnlyJob(job) && !international) {
    if (brlSalaries.length > 0) {
      const topStated = Math.max(...brlSalaries);
      if (topStated >= junior) {
        return Math.min(min, Math.round(topStated / 500) * 500);
      }
    }
    return junior;
  }

  const title = job.title;
  const isLeadOrArchitect =
    /\b(tech\s*lead|technical\s*lead|lead|arquiteto|architect|especialista|specialist|principal|staff)\b/i.test(
      title
    );
  const isSenior = /\b(s[eê]nior|sr\.?)\b/i.test(title);
  const isPjOnly = /\b(pj|pessoa\s+jur[ií]dica)\b/i.test(fullText) && !/\bclt\b/i.test(fullText);

  let target: number;
  if (isLeadOrArchitect) {
    target = max;
  } else if (isSenior) {
    target = isPjOnly || international ? max : mid;
  } else {
    target = isPjOnly ? mid : min;
  }

  // Se a descrição informa faixa salarial em BRL que intersecta [min, max], alinha dentro dessa faixa
  if (brlSalaries.length > 0) {
    const jobMin = Math.min(...brlSalaries);
    const jobMax = Math.max(...brlSalaries);
    const overlapLow = Math.max(min, jobMin);
    const overlapHigh = Math.min(max, jobMax);
    if (overlapLow <= overlapHigh) {
      target = Math.min(overlapHigh, Math.max(overlapLow, target));
      target = Math.round(target / 500) * 500;
    }
  }

  return Math.min(max, Math.max(min, target));
}

const CORE_DOTNET_REGEX =
  /(?:\.net\b|\bdotnet\b|\bc#|c\s*sharp\b|\bcsharp\b|asp\.net|\bblazor\b|\bentity\s+framework\b|\bnhibernate\b)/i;

const INCOMPATIBLE_TITLE_REGEX =
  /\b(java|kotlin|python|php|lamp|ruby|rails|golang|rust|cobol|abap|sap\b|salesforce|servicenow|wordpress|drupal|magento|ios|swift|android|flutter|react\s+native|qa\b|quality\s+assurance|test\s+automation|customer\s+support|support\s+specialist|scrum\s+master|product\s+owner|product\s+manager|project\s+manager|engineering\s+manager|tech\s+manager|devsecops|appsec|cybersecurity|security\s+engineer|data\s+scientist|data\s+engineer|ml\s+engineer|devops\s+engineer|sre\b|dba\b|ui\/ux|ux\s+designer|front[-\s]?end\s+only)\b/i;

const INCOMPATIBLE_DESC_STACK_REGEX =
  /\b(spring\s*boot|quarkus|hibernate|django|fastapi|flask|laravel|symfony|ruby\s+on\s+rails|sap\s+btp|kotlin|golang)\b/i;

/**
 * Pré-filtro determinístico de stack/cargo para evitar gastar cota diária do Gemini
 * em vagas que claramente pertencem a outra stack (Java, Python, PHP, Ruby, QA, Manager, etc.)
 * e não mencionam .NET / C#.
 */
export function checkStackCompatibility(job: JobInput): {
  compatible: boolean;
  reason?: string;
} {
  const fullText = `${job.title}\n${job.description}`;

  // Se menciona explicitamente .NET / C# / ASP.NET / Blazor em qualquer parte, sempre deixa a IA avaliar
  if (CORE_DOTNET_REGEX.test(fullText)) {
    return { compatible: true };
  }

  const titleMatch = job.title.match(INCOMPATIBLE_TITLE_REGEX);
  if (titleMatch) {
    return {
      compatible: false,
      reason: `Pré-filtro local: título focado em "${titleMatch[0]}" sem menção a .NET/C# na vaga.`,
    };
  }

  // Se não menciona .NET/C# nem no título nem na descrição, mas cita forte stack concorrente na descrição
  const descMatch = job.description.match(INCOMPATIBLE_DESC_STACK_REGEX);
  if (descMatch) {
    return {
      compatible: false,
      reason: `Pré-filtro local: descrição focada em "${descMatch[0]}" sem menção a .NET/C#.`,
    };
  }

  return { compatible: true };
}

/**
 * Executa apenas os pré-filtros determinísticos locais (stack incompatível e elegibilidade de Júnior).
 * Retorna um MatchResult pronto para descarte quando a vaga for reprovada localmente (0 chamadas à IA),
 * ou `null` quando a vaga deve seguir para avaliação na LLM.
 */
export function evaluatePreFilters(job: JobInput): MatchResult | null {
  const stackCheck = checkStackCompatibility(job);
  if (!stackCheck.compatible) {
    return {
      score: 15,
      matchedSkills: [],
      missingSkills: ['.NET / C#'],
      reason: stackCheck.reason ?? 'Stack principal incompatível com perfil .NET/C#.',
    };
  }

  const juniorCheck = checkJuniorEligibility(job);
  if (!juniorCheck.eligible) {
    return {
      score: 20,
      matchedSkills: [],
      missingSkills: ['Senioridade Pleno/Sênior (ou Júnior Home Office >= R$ 5.000 / Internacional)'],
      reason:
        juniorCheck.reason ??
        'Vaga Júnior em BRL incompatível (não é Home Office ou informa salário abaixo de R$ 5.000).',
    };
  }

  return null;
}

export async function evaluateJobMatch(
  profile: CandidateProfile,
  job: JobInput
): Promise<MatchResult> {
  const preFiltered = evaluatePreFilters(job);
  if (preFiltered) return preFiltered;

  const prompt = buildMatchPrompt(profile, job);
  return callGeminiJson(prompt, MatchResultSchema, 1);
}

/**
 * Avalia um lote de vagas em uma única chamada HTTP à LLM (Batch Matching),
 * multiplicando em até ~8-10x o rendimento da cota diária de requisições (RPD).
 */
export async function evaluateJobMatchBatch(
  profile: CandidateProfile,
  jobs: Array<JobInput & { id: number }>
): Promise<Map<number, MatchResult>> {
  const resultMap = new Map<number, MatchResult>();
  if (jobs.length === 0) return resultMap;

  const toLlm: Array<JobInput & { id: number }> = [];
  for (const job of jobs) {
    const preFiltered = evaluatePreFilters(job);
    if (preFiltered) {
      resultMap.set(job.id, preFiltered);
    } else {
      toLlm.push(job);
    }
  }

  if (toLlm.length === 0) return resultMap;

  if (toLlm.length === 1) {
    const single = toLlm[0]!;
    const match = await evaluateJobMatch(profile, single);
    resultMap.set(single.id, match);
    return resultMap;
  }

  const prompt = buildBatchMatchPrompt(profile, toLlm);
  const batchResponse = await callGeminiJson(prompt, BatchMatchResultSchema, 1);
  const validIds = new Set(toLlm.map((j) => j.id));

  for (const item of batchResponse.results) {
    if (validIds.has(item.jobId)) {
      resultMap.set(item.jobId, {
        score: item.score,
        matchedSkills: item.matchedSkills,
        missingSkills: item.missingSkills,
        reason: item.reason,
      });
    }
  }

  return resultMap;
}
