import { z } from 'zod';
import type { CandidateProfile, JobLanguage } from '../config/profile.js';
import { callGeminiJson } from './llmClient.js';
import { buildMatchPrompt } from './prompt.js';

export const MatchResultSchema = z.object({
  score: z.number().int().min(0).max(100),
  matchedSkills: z.array(z.string()),
  missingSkills: z.array(z.string()),
  reason: z.string().max(300),
});

export type MatchResult = z.infer<typeof MatchResultSchema>;

export interface JobInput {
  title: string;
  company: string;
  location: string | null;
  description: string;
}

const JUNIOR_REGEX = /\b(jr\.?|j[uú]nior)\b/i;
const MID_OR_SENIOR_REGEX =
  /\b(pleno|pl\.?|s[eê]nior|sr\.?|mid[-\s]?level|mid|lead|tech\s*lead|principal|staff|architect|arquiteto|especialista|specialist)\b/i;

function isJuniorOnlyJob(job: JobInput): boolean {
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
  if (
    loc.length > 0 &&
    !/\b(brasil|brazil|goi[aá]s|goi[aâ]nia|s[aã]o\s+paulo|rio\s+de\s+janeiro|minas\s+gerais|paran[aá]|santa\s+catarina|rio\s+grande\s+do\s+sul|bahia|pernambuco|cear[aá]|distrito\s+federal|bras[ií]lia)\b/i.test(
      loc
    )
  ) {
    return true;
  }

  const fullText = `${job.title}\n${job.company}\n${loc}\n${job.description}`;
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

function hasBrlSalaryAbove5000(text: string): boolean {
  const values: number[] = [];

  // Padrão 1: "R$ 5.500", "R$ 6000", "R$ 5.200,00"
  const brlRegex = /R\$\s*(\d{1,2}(?:\.\d{3})+|\d{4,5})(?:,\d{1,2})?/gi;
  let match: RegExpExecArray | null;
  while ((match = brlRegex.exec(text)) !== null) {
    const raw = (match[1] ?? '').replace(/\./g, '');
    const num = Number(raw);
    if (!Number.isNaN(num)) values.push(num);
  }

  // Padrão 2: "R$ 6k", "R$ 5.5 mil", "salário de 6 mil"
  const kRegex =
    /(?:R\$\s*|sal[aá]rio\s*(?:de|at[eé]|:)?\s*|remunera[çc][aã]o\s*(?:de|at[eé]|:)?\s*)(\d{1,2}(?:[.,]\d)?)\s*(?:k|mil)\b/gi;
  while ((match = kRegex.exec(text)) !== null) {
    const num = Number((match[1] ?? '').replace(',', '.')) * 1000;
    if (!Number.isNaN(num)) values.push(num);
  }

  return values.some((v) => v > 5000);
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
  if (hasForeignCurrencySalary(fullText) || isOutsideBrazilJob(job)) {
    return {
      isJunior: true,
      eligible: true,
      reason: 'Vaga Júnior internacional ou em moeda estrangeira (USD).',
    };
  }

  if (isHomeOfficeJob(job) && hasBrlSalaryAbove5000(fullText)) {
    return {
      isJunior: true,
      eligible: true,
      reason: 'Vaga Júnior em Real (BRL) com Home Office e salário > R$ 5.000.',
    };
  }

  return {
    isJunior: true,
    eligible: false,
    reason:
      'Descartada: vaga Júnior nacional (BRL) sem salário explícito acima de R$ 5.000 e Home Office.',
  };
}

export async function evaluateJobMatch(
  profile: CandidateProfile,
  job: JobInput
): Promise<MatchResult> {
  const juniorCheck = checkJuniorEligibility(job);
  if (!juniorCheck.eligible) {
    return {
      score: 20,
      matchedSkills: [],
      missingSkills: ['Senioridade Pleno/Sênior (ou Júnior > R$ 5.000 Home Office / USD)'],
      reason:
        juniorCheck.reason ??
        'Vaga Júnior em BRL sem salário acima de R$ 5.000 e Home Office.',
    };
  }

  const prompt = buildMatchPrompt(profile, job);
  return callGeminiJson(prompt, MatchResultSchema, 1);
}
