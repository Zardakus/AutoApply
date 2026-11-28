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

function resolveDeterministic(field: FormField, profile: CandidateProfile): string | null {
  const q = field.label.toLowerCase();

  if (q.includes('email') || q.includes('e-mail')) return profile.email;
  if (q.includes('phone') || q.includes('telefone') || q.includes('celular')) return profile.phoneNumber;
  if (q.includes('linkedin')) return profile.linkedinUrl;
  if ((q.includes('github') || q.includes('portf')) && profile.githubUrl) return profile.githubUrl;
  if (q.includes('cidade') || q.includes('city')) return `${profile.city}, ${profile.state}`;

  // Perguntas de anos de experiência por skill
  if (q.includes('years') || q.includes('anos')) {
    for (const [skill, years] of Object.entries(profile.experienceYearsBySkill)) {
      if (q.includes(skill.toLowerCase())) {
        return String(years);
      }
    }
    if (q.includes('total') || q.includes('software') || q.includes('desenvolvimento')) {
      return String(profile.totalExperienceYears);
    }
  }

  // Pretensão salarial numérica
  if ((q.includes('salário') || q.includes('salario') || q.includes('salary') || q.includes('pretensão')) && field.fieldType !== 'select' && field.fieldType !== 'radio') {
    return String(profile.compensation.monthlyBRL);
  }

  return null;
}
