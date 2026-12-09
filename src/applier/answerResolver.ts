import { z } from 'zod';
import type { CandidateProfile } from '../config/profile.js';
import type { AnswerSource } from '../db/jobRepository.js';
import { callGeminiJson, isLlmQuotaExhausted } from '../matcher/llmClient.js';
import { resolveDesiredSalaryBRL, type JobInput } from '../matcher/matchService.js';
import type { FormField } from './formMapper.js';

export const AnswerResultSchema = z.object({
  answer: z.string().nullable(),
  confidence: z.enum(['high', 'low']),
  reason: z.string().max(300),
});

export interface ResolvedAnswer {
  value: string | null;
  source: AnswerSource;
  reason?: string;
}

export async function resolveFieldAnswer(
  field: FormField,
  profile: CandidateProfile,
  job?: JobInput
): Promise<ResolvedAnswer> {
  // 1. Precedência 1: manter campo já pré-preenchido pelo LinkedIn,
  //    exceto campo de e-mail quando o profile.email preferido estiver disponível para seleção/preenchimento
  if (field.currentValue) {
    const qLower = field.label.toLowerCase();
    const isEmailField = qLower.includes('email') || qLower.includes('e-mail');
    if (isEmailField && field.currentValue.toLowerCase() !== profile.email.toLowerCase()) {
      if (field.fieldType === 'select' && field.options?.length) {
        const preferredOpt = field.options.find(
          (o) => o.trim().toLowerCase() === profile.email.toLowerCase()
        );
        if (preferredOpt) {
          return { value: preferredOpt, source: 'profile_rule' };
        }
      } else if (field.fieldType === 'text') {
        return { value: profile.email, source: 'profile_rule' };
      }
    }
    return { value: field.currentValue, source: 'prefilled' };
  }

  // 2. Precedência 2: regras determinísticas em profile.json
  const deterministic = resolveDeterministic(field, profile, job);
  if (deterministic !== null) {
    // Se o campo possui opções fechadas (select/radio), garante que o valor determinístico existe nas opções
    if (field.options?.length) {
      const exactOrCi = field.options.find(
        (o) => o === deterministic || o.toLowerCase() === deterministic.toLowerCase()
      );
      if (exactOrCi) {
        return { value: exactOrCi, source: 'profile_rule' };
      }
    } else {
      return { value: deterministic, source: 'profile_rule' };
    }
  }

  // Campos opcionais sem regra determinística não precisam consumir cota da LLM (ex.: perguntas opcionais de diversidade)
  if (!field.isRequired) {
    return { value: null, source: 'unmapped', reason: 'Campo opcional sem regra determinística.' };
  }

  // Se a cota diária da LLM já se esgotou neste run, evita tentar novamente e libera imediatamente para revisão
  if (isLlmQuotaExhausted()) {
    return {
      value: null,
      source: 'unmapped',
      reason: 'Cota diária da LLM esgotada neste run.',
    };
  }

  // 3. Precedência 3: llm_derived restrito a opções fechadas ou formatação de fatos do profile.json
  const desiredSalaryForJob = resolveDesiredSalaryBRL(profile, job);
  const prompt = [
    'Você preenche formulários de candidatura seguindo estritamente a política ZERO-ALUCINAÇÃO.',
    'Use SOMENTE fatos explicitamente presentes no profile.json abaixo.',
    `Para qualquer pergunta de pretensão/faixa salarial mensal em BRL nesta vaga específica, utilize exatamente R$ ${desiredSalaryForJob}/mês.`,
    'Retorne APENAS um objeto JSON com exatamente as chaves:',
    '- "answer": string com a resposta (ou null se o dado não existir no perfil)',
    '- "confidence": "high" ou "low"',
    '- "reason": justificativa curta de até 150 caracteres',
    'Se a pergunta pedir algo não presente no perfil, retorne {"answer": null, "confidence": "low", "reason": "Dado ausente no perfil"}.',
    field.options?.length
      ? `Se responder, o campo "answer" DEVE ser exatamente uma das opções válidas: ${JSON.stringify(field.options)}.`
      : 'Se o tipo for "number", retorne apenas dígitos em "answer" (sem símbolos ou texto).',
    '',
    `PERGUNTA: ${field.label}`,
    `TIPO: ${field.fieldType}`,
    `OBRIGATÓRIO: ${field.isRequired}`,
    '',
    'PROFILE.JSON:',
    JSON.stringify(profile, null, 2),
  ].join('\n');

  let result: z.infer<typeof AnswerResultSchema>;
  try {
    result = await callGeminiJson(prompt, AnswerResultSchema, 1);
  } catch (err) {
    return {
      value: null,
      source: 'unmapped',
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  if (!result.answer || result.confidence === 'low') {
    return { value: null, source: 'unmapped', reason: result.reason };
  }

  if (field.options?.length && !field.options.includes(result.answer)) {
    return { value: null, source: 'unmapped', reason: 'Resposta da LLM fora das opções permitidas.' };
  }

  return { value: result.answer, source: 'llm_derived', reason: result.reason };
}

function matchesSkillInText(textLower: string, skill: string): boolean {
  const s = skill.toLowerCase();
  // Para skills curtas ou com símbolos (ex.: "C#", ".NET", "VB", "SQL"), evita falso positivo dentro de outras palavras
  const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, 'i');
  return pattern.test(textLower);
}

function matchBooleanOption(options: string[] | undefined, value: boolean): string | null {
  if (!options || options.length === 0) return value ? 'Sim' : 'Não';
  const yesPatterns = [/^(yes|sim|true)$/i, /\b(yes|sim|i have read and accept|concordo|aceito)\b/i];
  const noPatterns = [/^(no|não|nao|false)$/i, /\b(no|não|nao|do not|don't|none|nenhum|nenhuma)\b/i];
  const patterns = value ? yesPatterns : noPatterns;
  for (const pat of patterns) {
    const found = options.find((o) => pat.test(o.trim()));
    if (found) return found;
  }
  return null;
}

function resolveDeterministic(
  field: FormField,
  profile: CandidateProfile,
  job?: JobInput
): string | null {
  const q = field.label.toLowerCase().replace(/\*\s*$/, '').trim();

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

  // Tipo de telefone (ex.: "Type*" com opções Mobile / Home / Work)
  if (
    (q === 'type' || q === 'tipo' || q.includes('phone type') || q.includes('tipo de telefone')) &&
    field.options?.length
  ) {
    const mobileOpt = field.options.find((o) => /^(mobile|celular|cell)$/i.test(o.trim()));
    if (mobileOpt) return mobileOpt;
  }

  // Links (LinkedIn / GitHub) — apenas em campos de texto e sem confundir "on-site" com "site"
  if (field.fieldType === 'text') {
    if (q.includes('linkedin')) return profile.linkedinUrl;
    if (
      (q.includes('github') ||
        q.includes('portf') ||
        q.includes('website') ||
        /\bsite\s+(pessoal|portf)/i.test(q)) &&
      profile.githubUrl
    ) {
      return profile.githubUrl;
    }
  }

  // Localização / Cidade / Estado / Endereço / País / CEP (nunca em radio/checkbox e sem confundir "privacidade" com "cidade")
  if (
    field.fieldType !== 'radio' &&
    field.fieldType !== 'checkbox' &&
    (/\bcidade\b/i.test(q) ||
      /\bcity\b/i.test(q) ||
      /\blocation\b/i.test(q) ||
      /\blocaliza[çc][aã]o\b/i.test(q) ||
      q.includes('onde você mora') ||
      q === 'street address' ||
      q === 'address' ||
      q === 'endereço')
  ) {
    return `${profile.city}, ${profile.state}, ${profile.country}`;
  }
  if (q === 'estado' || q === 'state') return profile.state;
  if (q === 'país' || q === 'pais' || q === 'country') {
    if (field.options?.length) {
      const brOpt = field.options.find((o) => /^(brasil|brazil)$/i.test(o.trim()));
      if (brOpt) return brOpt;
    }
    if (q === 'country' && /^brasil$/i.test(profile.country)) {
      return 'Brazil';
    }
    return profile.country;
  }
  if (
    q.includes('zip') ||
    q.includes('postal code') ||
    q.includes('código postal') ||
    q.includes('codigo postal') ||
    /\bcep\b/i.test(q)
  ) {
    return profile.fixedAnswers['postalCode'] ?? null;
  }
  if (/\bcpf\b/i.test(q)) {
    return profile.fixedAnswers['cpf'] ?? null;
  }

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

  // Perguntas de anos de experiência ou uso diário/prático por skill (ordenadas do nome mais longo para o mais curto)
  if (
    q.includes('years') ||
    q.includes('anos') ||
    q.includes('tempo de experiência') ||
    q.includes('experiência com') ||
    q.includes('experiência prática') ||
    q.includes('experiencia pratica') ||
    q.includes('experiência profissional') ||
    q.includes('hands-on experience') ||
    q.includes('experience with') ||
    q.includes('experience in') ||
    q.includes('daily basis') ||
    q.includes('write or review')
  ) {
    const sortedSkills = Object.entries(profile.experienceYearsBySkill).sort(
      (a, b) => b[0].length - a[0].length
    );
    const matchedSkill = sortedSkills.find(([skill]) => matchesSkillInText(q, skill));

    // Pergunta booleana (Yes/No) do tipo "Possui experiência prática com Quarkus?" ou "Do you write C# daily?"
    if (field.fieldType === 'radio' || field.fieldType === 'select') {
      if (matchedSkill) {
        return matchBooleanOption(field.options, true);
      }
      if (
        (/\b(possui|tem|have|has|do you)\b.*\b(experi[eê]ncia|experience|write|review|use|work)\b/i.test(q) &&
          /\b(com|em|with|in|code|daily)\b/i.test(q))
      ) {
        return matchBooleanOption(field.options, false);
      }
    }

    if (matchedSkill) {
      return String(matchedSkill[1]);
    }

    // Se for pergunta numérica específica de tecnologia ausente no perfil ("Quantos anos de experiência... com [X]?"), responde 0
    const asksSpecificTechYears =
      q.includes('há quantos anos você já usa') ||
      q.includes('how many years of work experience do you have with') ||
      (/\b(quantos anos|how many years)\b/i.test(q) &&
        /\b(com|em|usando|with|in|using)\b/i.test(q) &&
        !/\b(desenvolvimento de software|software development|programação|programming|ti|it|área|area|total)\b/i.test(
          q
        ));
    if (asksSpecificTechYears) {
      return '0';
    }

    if (
      q.includes('total') ||
      q.includes('software') ||
      q.includes('desenvolvimento') ||
      q.includes('development') ||
      /\b(quantos anos|how many years)\b/i.test(q)
    ) {
      return String(profile.totalExperienceYears);
    }
  }

  // Taxa horária / Hourly rate (em USD)
  if (q.includes('hourly rate') || q.includes('rate per hour') || q.includes('valor hora')) {
    return profile.fixedAnswers['hourlyRateUSD'] ?? '50';
  }

  // Confirmações diretas em texto ("Are you ok with...", "Are you okay with...", "Shortlisted candidates will be contacted via email...")
  if (
    q.startsWith('are you ok with') ||
    q.startsWith('are you okay with') ||
    q.includes('shortlisted candidates will be contacted via email')
  ) {
    if (field.options?.length) {
      return matchBooleanOption(field.options, true);
    }
    return 'Yes';
  }

  // Pretensão salarial / remuneração numérica (dinâmica conforme nível e escopo da vaga)
  if (
    (q.includes('salário') ||
      q.includes('salario') ||
      q.includes('salarial') ||
      q.includes('salary') ||
      q.includes('pretensão') ||
      q.includes('pretensao') ||
      q.includes('expectativa') ||
      q.includes('remuneração') ||
      q.includes('remuneracao') ||
      q.includes('compensation')) &&
    field.fieldType !== 'select' &&
    field.fieldType !== 'radio'
  ) {
    return String(resolveDesiredSalaryBRL(profile, job));
  }

  // Empresa atual / Cargo atual / Datas de experiência / Disponibilidade
  if (
    q === 'company' ||
    q === 'empresa' ||
    q.includes('company where you work') ||
    q.includes('empresa em que você trabalha') ||
    q.includes('empresa atual') ||
    q.includes('current company') ||
    q.includes('current employer')
  ) {
    return profile.fixedAnswers['currentCompany'] ?? 'LG Lugar de Gente';
  }
  if (
    q.includes('cargo atual') ||
    q.includes('current role') ||
    q.includes('current job title') ||
    q.includes('your title') ||
    q.includes('job title') ||
    q === 'title' ||
    q === 'cargo'
  ) {
    return profile.fixedAnswers['currentRole'] ?? 'Desenvolvedor Backend Pleno (.NET / C#)';
  }
  if (
    q === 'i currently work here' ||
    q.includes('currently work here') ||
    q.includes('trabalho atualmente neste cargo')
  ) {
    return 'true';
  }
  if (field.fieldType === 'select' && field.options?.length) {
    const isMonthSelect =
      field.options.some((o) => /^(janeiro|january)$/i.test(o.trim())) &&
      field.options.some((o) => /^(dezembro|december)$/i.test(o.trim()));
    if (isMonthSelect) {
      return field.options.find((o) => /^(janeiro|january)$/i.test(o.trim())) ?? field.options[0] ?? null;
    }

    const isYearSelect =
      field.options.includes('2022') && field.options.includes('2025');
    if (isYearSelect) {
      if (q === 'to' || q === 'até' || q === 'fim') {
        return field.options.includes('2026') ? '2026' : field.options[0] ?? null;
      }
      return '2022';
    }
  }
  if ((q === 'from' || q === 'de' || q === 'início' || q === 'mês' || q === 'mes' || q === 'month') && field.fieldType === 'select' && field.options?.length) {
    if (field.options.includes('2022')) return '2022';
    return field.options[0] ?? null;
  }
  if ((q === 'to' || q === 'até' || q === 'fim' || q === 'ano' || q === 'year') && field.fieldType === 'select' && field.options?.length) {
    if (field.options.includes('2026')) return '2026';
    if (field.options.includes('2022')) return '2022';
    return field.options[0] ?? null;
  }
  if (
    q.includes('claude code') ||
    q.includes('github copilot') ||
    q.includes('cursor') ||
    q.includes('ferramentas de ia') ||
    q.includes('ai tools')
  ) {
    return matchBooleanOption(field.options, true);
  }
  if (q.includes('modelo híbrido') || q.includes('hybrid') || q.includes('híbrido')) {
    return matchBooleanOption(field.options, true);
  }
  if (q === 'school' || q === 'instituição de ensino' || q === 'universidade' || q === 'faculdade') {
    return 'UniAlfa';
  }
  if (q === 'degree' || q === 'diploma' || q === 'grau') {
    return 'Bacharelado';
  }
  if (q.includes('major') || q.includes('field of study') || q.includes('área de estudo') || q === 'curso') {
    return 'Sistemas de Informação';
  }
  if (
    (q.includes('disponibilidade') || q.includes('availability') || q.includes('when can you start')) &&
    field.fieldType === 'text'
  ) {
    return profile.fixedAnswers['availability'] ?? 'Imediata';
  }

  // Consentimento LGPD / Privacidade / Termos de processamento de dados / Gravação de entrevista
  if (
    q.includes('consent') ||
    q.includes('concordo') ||
    q.includes('concorda') ||
    q.includes('autorizo') ||
    q.includes('política de privacidade') ||
    q.includes('politica de privacidade') ||
    q.includes('privacy policy') ||
    q.includes('data privacy') ||
    q.includes('lgpd') ||
    q.includes('dados pessoais') ||
    q.includes('personal data') ||
    q.includes('agree to the terms') ||
    q.includes('do you agree')
  ) {
    if (field.fieldType === 'checkbox') return 'true';
    if (field.options?.length) {
      const acceptOpt = field.options.find((o) => /\b(accept|agree|concordo|aceito|yes|sim|acknowledge)\b/i.test(o));
      if (acceptOpt) return acceptOpt;
    }
    return 'Yes';
  }

  // Já trabalhou ou trabalha atualmente na empresa contratante
  if (
    q.includes('já trabalhou') ||
    q.includes('ja trabalhou') ||
    q.includes('worked at') ||
    q.includes('worked for') ||
    q.includes('previously worked') ||
    q.includes('former employee') ||
    q.includes('ex-funcionário') ||
    q.includes('ex-funcionario')
  ) {
    return matchBooleanOption(field.options, false);
  }

  // Como conheceu a vaga (LinkedIn)
  if (
    q.includes('how did you hear') ||
    q.includes('where did you hear') ||
    q.includes('como conheceu') ||
    q.includes('como ficou sabendo') ||
    q.includes('onde viu')
  ) {
    if (field.options?.length) {
      const liOpt = field.options.find((o) => o.toLowerCase().includes('linkedin'));
      if (liOpt) return liOpt;
    }
    return profile.fixedAnswers['howDidYouHear'] ?? 'LinkedIn';
  }

  // Parentes / familiares / conhecidos na empresa
  if (
    q.includes('relatives') ||
    q.includes('family member') ||
    q.includes('parentes') ||
    q.includes('familiares') ||
    q.includes('acquaintances')
  ) {
    if (!field.options?.length && /\b(relatives|family member|acquaintances)\b/i.test(q)) {
      return 'No';
    }
    return matchBooleanOption(field.options, false);
  }

  // Acessibilidade / PcD / Necessidades especiais
  if (
    q.includes('accessibility') ||
    q.includes('acessibilidade') ||
    q.includes('disability') ||
    q.includes('deficiência') ||
    q.includes('pcd') ||
    q.includes('special needs') ||
    q.includes('accommodate you') ||
    q.includes('necessidades especiais')
  ) {
    if (!field.options?.length && /\b(special needs|accommodate|accessibility|disability)\b/i.test(q)) {
      return 'No';
    }
    return matchBooleanOption(field.options, false);
  }

  // Trabalho presencial diário fora da cidade do candidato
  if (
    (q.includes('on-site work') || q.includes('trabalho presencial') || q.includes('atuar presencialmente')) &&
    !q.includes(profile.city.toLowerCase())
  ) {
    return matchBooleanOption(field.options, false);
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
      if (q.includes('english') && !q.includes('inglês') && !q.includes('ingles')) {
        return profile.englishLevel;
      }
      return profile.fixedAnswers['englishLevel'] ?? profile.englishLevel;
    }
  }

  // Mapeamento direto em fixedAnswers
  for (const [key, val] of Object.entries(profile.fixedAnswers)) {
    if (q === key.toLowerCase()) {
      return val;
    }
  }

  // Perguntas abertas / Dissertativas (textarea ou resumo/carta/apresentação) em PT e EN
  const defaultSummaryPt =
    profile.fixedAnswers['summaryPt'] ??
    'Engenheiro de Software com 5 anos de experiência em desenvolvimento Backend e Full-Stack com C#, .NET, ASP.NET Core, REST APIs, SQL Server, PostgreSQL, Redis, RabbitMQ, Docker e Clean Architecture.';
  const defaultSummaryEn =
    profile.fixedAnswers['summaryEn'] ??
    'Software Engineer with 5 years of experience in Backend and Full-Stack development using C#, .NET, ASP.NET Core, REST APIs, SQL Server, PostgreSQL, Redis, RabbitMQ, Docker, and Clean Architecture.';

  const isOpenQuestionEn =
    /\b(summary|about yourself|your experience|why do you want|why are you|cover letter|additional information|tell us about|note to hiring|anything else|describe your)\b/i.test(
      q
    );
  const isOpenQuestionPt =
    /\b(resumo|sobre voc[eê]|sua experi[eê]ncia|por que|motiva[çc][aã]o|apresenta[çc][aã]o|carta de apresenta[çc][aã]o|conte-nos|observa[çc][oõ]es|mensagem|fale sobre|descreva sua)\b/i.test(
      q
    );

  if (isOpenQuestionEn) return defaultSummaryEn;
  if (isOpenQuestionPt) return defaultSummaryPt;

  if (field.fieldType === 'textarea') {
    const looksEnglish =
      /\b(what|why|how|describe|tell|please|experience|role|team|work|project)\b/i.test(q) &&
      !/[ãõçáéíóúâêô]/i.test(q);
    return looksEnglish ? defaultSummaryEn : defaultSummaryPt;
  }

  return null;
}
