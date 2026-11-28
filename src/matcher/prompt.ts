import type { CandidateProfile } from '../config/profile.js';

export function buildMatchPrompt(
  profile: CandidateProfile,
  job: { title: string; company: string; location: string | null; description: string }
): string {
  return [
    'Você é um avaliador técnico rigoroso de aderência de vagas de software.',
    'Compare o perfil do candidato com a descrição da vaga e retorne APENAS um JSON válido com:',
    '- score: inteiro de 0 a 100',
    '- matchedSkills: array de strings com skills aderentes',
    '- missingSkills: array de strings com requisitos críticos ausentes no perfil',
    '- reason: resumo objetivo em português (máximo 280 caracteres)',
    '',
    'Regras de pontuação:',
    '- Penalize fortemente se a vaga exigir idioma fluente/nativo incompatível ou stack principal totalmente diferente.',
    '- Penalize se exigir trabalho presencial fora da cidade/estado do candidato.',
    '- Nunca invente skills que não estejam no perfil.',
    '',
    'PERFIL DO CANDIDATO (JSON):',
    JSON.stringify(profile, null, 2),
    '',
    `VAGA: ${job.title} | Empresa: ${job.company} | Local: ${job.location ?? 'Não informado'}`,
    'DESCRIÇÃO:',
    job.description.slice(0, 8000),
  ].join('\n');
}
