import type { CandidateProfile } from '../config/profile.js';

const SCORING_RULES = [
  'Regras de pontuação:',
  '- Penalize fortemente se a vaga exigir idioma fluente/nativo incompatível ou stack principal totalmente diferente.',
  '- Penalize se exigir trabalho presencial fora da cidade/estado do candidato.',
  '- Regra de Senioridade e Moeda:',
  '  * Se a vaga for para fora do Brasil (empresa internacional / descrição em inglês para exterior) OU com salário em Dólar (USD)/moeda estrangeira: vagas JÚNIOR, PLENO e SÊNIOR devem ser avaliadas normalmente sem penalizar por ser Júnior.',
  '  * Se a vaga for nacional (Brasil / em Real BRL): avalie normalmente apenas vagas PLENO ou SÊNIOR. Vagas JÚNIOR em Real (BRL) só são aceitas se forem Home Office/Remoto E informarem explicitamente salário acima de R$ 5.000 (caso contrário, atribua score <= 25).',
  '- Nunca invente skills que não estejam no perfil.',
];

function compactDescription(description: string, maxChars: number): string {
  return description
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars);
}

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
    ...SCORING_RULES,
    '',
    'PERFIL DO CANDIDATO (JSON):',
    JSON.stringify(profile, null, 2),
    '',
    `VAGA: ${job.title} | Empresa: ${job.company} | Local: ${job.location ?? 'Não informado'}`,
    'DESCRIÇÃO:',
    compactDescription(job.description, 8000),
  ].join('\n');
}

export function buildBatchMatchPrompt(
  profile: CandidateProfile,
  jobs: Array<{ id: number; title: string; company: string; location: string | null; description: string }>
): string {
  const jobsBlock = jobs
    .map((job, idx) =>
      [
        `--- VAGA #${idx + 1} (jobId: ${job.id}) ---`,
        `TÍTULO: ${job.title} | EMPRESA: ${job.company} | LOCAL: ${job.location ?? 'Não informado'}`,
        'DESCRIÇÃO:',
        compactDescription(job.description, 2400),
      ].join('\n')
    )
    .join('\n\n');

  return [
    'Você é um avaliador técnico rigoroso de aderência de vagas de software.',
    `Avalie TODAS as ${jobs.length} vagas abaixo em relação ao perfil do candidato e retorne APENAS um objeto JSON válido no formato:`,
    '{',
    '  "results": [',
    '    {',
    '      "jobId": 123,',
    '      "score": 85,',
    '      "matchedSkills": ["C#", ".NET"],',
    '      "missingSkills": ["React"],',
    '      "reason": "Resumo objetivo em português (máximo 260 caracteres)"',
    '    }',
    '  ]',
    '}',
    '',
    `IMPORTANTE: O array "results" DEVE conter exatamente 1 item para cada jobId listado (${jobs.map((j) => j.id).join(', ')}).`,
    '',
    ...SCORING_RULES,
    '',
    'PERFIL DO CANDIDATO (JSON):',
    JSON.stringify(profile, null, 2),
    '',
    'VAGAS PARA AVALIAR:',
    jobsBlock,
  ].join('\n');
}
