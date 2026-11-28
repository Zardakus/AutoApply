import { z } from 'zod';
import type { CandidateProfile } from '../config/profile.js';
import type { AnswerSource } from '../db/jobRepository.js';
import { callGeminiJson } from '../matcher/llmClient.js';
import type { FormField } from './formMapper.js';

export const AnswerResultSchema = z.object({
  answer: z.string().nullable(),
  confidence: z.enum(['high', 'low']),
  reason: z.string().max(200),
});

export interface ResolvedAnswer {
  value: string | null;
  source: AnswerSource;
  reason?: string;
}

export async function resolveFieldAnswer(
  field: FormField,
  profile: CandidateProfile
): Promise<ResolvedAnswer> {
  // 1. Precedência 1: manter campo já pré-preenchido pelo LinkedIn
  if (field.currentValue) {
    return { value: field.currentValue, source: 'prefilled' };
  }

  // 2. Precedência 2: regras determinísticas em profile.json
  const deterministic = resolveDeterministic(field, profile);
  if (deterministic !== null) {
    return { value: deterministic, source: 'profile_rule' };
  }

  // 3. Precedência 3: llm_derived restrito a opções fechadas ou formatação de fatos do profile.json
  const prompt = [
    'Você preenche formulários de candidatura seguindo estritamente a política ZERO-ALUCINAÇÃO.',
    'Use SOMENTE fatos explicitamente presentes no profile.json abaixo.',
    'Se a pergunta pedir algo não presente no perfil, retorne answer: null e confidence: "low".',
    field.options?.length
      ? `Se responder, o campo "answer" DEVE ser exatamente uma das opções válidas: ${JSON.stringify(field.options)}.`
      : 'Se o tipo for "number", retorne apenas dígitos (sem símbolos ou texto).',
    '',
    `PERGUNTA: ${field.label}`,
    `TIPO: ${field.fieldType}`,
    `OBRIGATÓRIO: ${field.isRequired}`,
    '',
    'PROFILE.JSON:',
    JSON.stringify(profile, null, 2),
  ].join('\n');

  const result = await callGeminiJson(prompt, AnswerResultSchema, 1);

  if (!result.answer || result.confidence === 'low') {
    return { value: null, source: 'unmapped', reason: result.reason };
  }

  if (field.options?.length && !field.options.includes(result.answer)) {
    return { value: null, source: 'unmapped', reason: 'Resposta da LLM fora das opções permitidas.' };
  }

  return { value: result.answer, source: 'llm_derived', reason: result.reason };
}

function matchBooleanOption(options: string[] | undefined, value: boolean): string | null {
  if (!options || options.length === 0) return value ? 'Sim' : 'Não';
  const yesPatterns = [/^(yes|sim|true)$/i, /\b(yes|sim)\b/i];
  const noPatterns = [/^(no|não|nao|false)$/i, /\b(no|não|nao)\b/i];
  const patterns = value ? yesPatterns : noPatterns;
  for (const pat of patterns) {
    const found = options.find((o) => pat.test(o.trim()));
    if (found) return found;
  }
  return null;
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Procura a skill como termo inteiro na pergunta (do nome mais longo para o mais curto).
 * Evita casar "Git" dentro de "digital", "SQL" dentro de "NoSQL" e "VB" dentro de "VB.NET".
 */
function findSkillYears(question: string, profile: CandidateProfile): number | null {
  const text = normalizeText(question);
  const skills = Object.entries(profile.experienceYearsBySkill).sort((a, b) => b[0].length - a[0].length);
  for (const [skill, years] of skills) {
    const pattern = new RegExp(`(?<![\\w.#+])${escapeRegExp(normalizeText(skill))}(?![\\w#+]|\\.\\w)`);
    if (pattern.test(text)) return years;
  }
  return null;
}

/**
 * Valida a resposta determinística contra o tipo do campo:
 * - select/radio/checkbox: só vale se for exatamente uma das opções (devolve o texto da opção);
 * - number: só dígitos;
 * - texto livre: aceita.
 * Assim "5" (anos de C#) nunca vai para um rádio Sim/Não; o campo segue para a LLM restrita às opções.
 */
function resolveDeterministic(field: FormField, profile: CandidateProfile): string | null {
  const candidate = deterministicCandidate(field, profile);
  if (candidate === null) return null;

  if (field.fieldType === 'select' || field.fieldType === 'radio' || field.fieldType === 'checkbox') {
    const wanted = normalizeText(candidate);
    return field.options?.find((o) => normalizeText(o) === wanted) ?? null;
  }
  if (field.fieldType === 'number') {
    return /^\d+([.,]\d+)?$/.test(candidate.trim()) ? candidate.trim() : null;
  }
  return candidate;
}

function deterministicCandidate(field: FormField, profile: CandidateProfile): string | null {
  const q = field.label.toLowerCase();

  // Nome / Primeiro nome / Sobrenome
  if (q === 'nome completo' || q === 'full name') return profile.fullName;
  if (q === 'nome' || q === 'primeiro nome' || q === 'first name') {
    return profile.fullName.split(' ')[0] ?? profile.fullName;
  }
  if (q === 'sobrenome' || q === 'last name') {
    const parts = profile.fullName.split(' ');
    return parts.length > 1 ? parts.slice(1).join(' ') : profile.fullName;
  }

  // E-mail
  if (q.includes('email') || q.includes('e-mail')) return profile.email;

  // Código do país do telefone
  if (q.includes('country code') || q.includes('código do país')) {
    if (field.options?.length) {
      const brOpt = field.options.find(
        (o) => o.toLowerCase().includes('brazil') || o.toLowerCase().includes('brasil') || o.includes(profile.phoneCountryCode)
      );
      if (brOpt) return brOpt;
    }
    return profile.phoneCountryCode;
  }

  // Telefone / Celular
  if (q.includes('phone') || q.includes('telefone') || q.includes('celular') || q.includes('mobile')) {
    return profile.phoneNumber;
  }

  // Links (LinkedIn / GitHub)
  if (q.includes('linkedin')) return profile.linkedinUrl;
  // "site" sozinho casaria com "on-site"; só aceita site pessoal/portfólio.
  if (
    (q.includes('github') || q.includes('portf') || /\b(web ?site|site pessoal|personal site)\b/.test(q)) &&
    profile.githubUrl
  ) {
    return profile.githubUrl;
  }

  // Localização / Cidade / Estado
  if (q.includes('cidade') || q.includes('city') || q === 'location' || q === 'localização') {
    return `${profile.city}, ${profile.state}`;
  }
  if (q === 'estado' || q === 'state') return profile.state;
  if (q === 'país' || q === 'country') return profile.country;

  // Autorização de trabalho e patrocínio de visto (PRD Seção 5)
  if (
    q.includes('sponsorship') ||
    q.includes('patrocínio') ||
    q.includes('visa') ||
    q.includes('visto')
  ) {
    return matchBooleanOption(field.options, profile.workAuthorization.requiresSponsorship);
  }
  if (
    q.includes('legally authorized') ||
    q.includes('authorized to work') ||
    q.includes('autorizado a trabalhar') ||
    q.includes('permissão para trabalhar')
  ) {
    return matchBooleanOption(field.options, profile.workAuthorization.brazil);
  }

  // Aviso prévio / disponibilidade em dias
  if (q.includes('notice period') || q.includes('aviso prévio') || q.includes('dias para iniciar')) {
    if (field.fieldType === 'number' || !field.options?.length) {
      return String(profile.noticePeriodDays);
    }
  }

  // Perguntas de anos de experiência por skill (ordenadas do nome mais longo para o mais curto)
  if (
    q.includes('years') ||
    q.includes('anos') ||
    q.includes('tempo de experiência') ||
    q.includes('experiência com')
  ) {
    const skillYears = findSkillYears(field.label, profile);
    if (skillYears !== null) {
      return String(skillYears);
    }
    if (q.includes('total') || q.includes('software') || q.includes('desenvolvimento') || q.includes('development')) {
      return String(profile.totalExperienceYears);
    }
  }

  // Pretensão salarial numérica
  if (
    (q.includes('salário') ||
      q.includes('salario') ||
      q.includes('salary') ||
      q.includes('pretensão') ||
      q.includes('remuneração') ||
      q.includes('compensation')) &&
    field.fieldType !== 'select' &&
    field.fieldType !== 'radio' &&
    // Valor anual ou em outra moeda não é o mensal em BRL: deixa para a LLM converter.
    !/(anual|annual|per year|por ano|yearly|usd|us\$|dollar|d[oó]lar|eur\b|euro)/.test(q)
  ) {
    return String(profile.compensation.monthlyBRL);
  }

  // Nível de inglês quando há opção direta correspondente
  if (q.includes('inglês') || q.includes('ingles') || q.includes('english')) {
    if (field.options?.length) {
      const match = field.options.find(
        (o) =>
          o.toLowerCase().includes(profile.englishLevel.toLowerCase()) ||
          (profile.englishLevel.toLowerCase() === 'advanced' &&
            (o.toLowerCase().includes('avançado') || o.toLowerCase().includes('fluent') || o.toLowerCase().includes('fluente') || o.toLowerCase().includes('professional')))
      );
      if (match) return match;
    } else if (field.fieldType === 'text') {
      return profile.fixedAnswers['englishLevel'] ?? profile.englishLevel;
    }
  }

  // Mapeamento direto em fixedAnswers
  for (const [key, val] of Object.entries(profile.fixedAnswers)) {
    if (q === key.toLowerCase()) {
      return val;
    }
  }

  return null;
}
