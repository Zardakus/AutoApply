import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright';
import { humanType, pauseBetweenFields, randomInt, sleep } from '../browser/humanize.js';
import { getResumePath, type CandidateProfile } from '../config/profile.js';
import type { JobRecord, JobRepository } from '../db/jobRepository.js';
import { resolveFieldAnswer } from '../applier/answerResolver.js';
import type { FormField } from '../applier/formMapper.js';
import { detectJobLanguage, resolveDesiredSalaryBRL } from '../matcher/matchService.js';
import {
  cleanExternalLabel,
  detectCaptchaOnPage,
  saveExternalScreenshot,
} from './externalHelpers.js';
import type { ExternalOutcome } from './greenhouseRunner.js';

const STANDARD_INHIRE_NAMES = new Set([
  'name',
  'email',
  'phone',
  'phoneCountry',
  'linkedinUsername',
  'cep',
  'address-display',
  'resume',
  'salaryExpectation',
  'isIndication',
  'privacyPolicy',
]);

export async function runInhireApplication(
  page: Page,
  repo: JobRepository,
  profile: CandidateProfile,
  job: JobRecord,
  externalUrl: string,
  options: { dryRun: boolean; runId: number }
): Promise<ExternalOutcome> {
  if (!page.url().includes('inhire.app')) {
    await page.goto(externalUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  }
  await sleep(randomInt(2200, 3400));

  const bodyLower = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
  if (
    bodyLower.includes('vaga encerrada') ||
    bodyLower.includes('não está mais disponível') ||
    bodyLower.includes('página não encontrada') ||
    bodyLower.includes('position is closed')
  ) {
    repo.markJobOutcome(job.id, 'expired');
    return 'expired';
  }

  const captchaBefore = await detectCaptchaOnPage(page);
  if (captchaBefore) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'inhire-captcha');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: `CAPTCHA detectado no InHire (${captchaBefore}).`,
    });
    return 'needs_review';
  }

  // Abre o formulário de candidatura (se ainda estiver na descrição da vaga)
  const nameInput = page.locator('input[name="name"]').first();
  if (!(await nameInput.isVisible().catch(() => false))) {
    const startBtn = page
      .locator(
        'button:has-text("Candidatar-se para a vaga"):visible, button:has-text("Candidatar-se"):visible, button:has-text("Candidatar"):visible, button:has-text("Apply for this job"):visible'
      )
      .first();
    if (await startBtn.isVisible().catch(() => false)) {
      await startBtn.click().catch(() => undefined);
      await sleep(randomInt(1500, 2400));
    }
  }

  if (!(await nameInput.isVisible().catch(() => false))) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'inhire-no-form');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: 'Formulário de candidatura do InHire não ficou visível.',
    });
    return 'needs_review';
  }

  // 1. Preenche campos padrão da Etapa 1 ("Informações")
  const jobLang = detectJobLanguage(job);
  const resumePath = getResumePath(jobLang);
  if (fs.existsSync(resumePath)) {
    const fileInput = page.locator('input[type="file"][name="resume"], input[type="file"]').first();
    if ((await fileInput.count().catch(() => 0)) > 0) {
      await fileInput.setInputFiles(resumePath).catch(() => undefined);
      console.log(`[inhire] Currículo (${jobLang}) anexado: ${path.basename(resumePath)}`);
      await sleep(randomInt(1500, 2300));
    }
  }

  const cep = (profile.fixedAnswers['postalCode'] ?? '75388686').replace(/\D/g, '');
  const standardInputs: Array<{ selector: string; value: string; label: string; waitAfterMs?: number }> = [
    { selector: 'input[name="name"]', value: profile.fullName, label: 'Nome completo' },
    { selector: 'input[name="email"]', value: profile.email, label: 'E-mail' },
    { selector: 'input[name="phone"]', value: profile.phoneNumber, label: 'Celular com DDD' },
    { selector: 'input[name="linkedinUsername"]', value: profile.linkedinUrl, label: 'LinkedIn' },
    { selector: 'input[name="cep"]', value: cep, label: 'CEP', waitAfterMs: 1400 },
  ];

  for (const item of standardInputs) {
    const loc = page.locator(item.selector).first();
    if (!(await loc.isVisible().catch(() => false))) continue;
    await humanType(loc, item.value);
    repo.upsertAnswer({
      jobId: job.id,
      questionLabel: item.label,
      fieldType: 'text',
      isRequired: true,
      answerValue: item.value,
      source: 'profile_rule',
    });
    if (item.waitAfterMs) {
      await sleep(item.waitAfterMs);
    } else {
      await pauseBetweenFields();
    }
  }

  // Pretensão salarial (InHire já aplica máscara em reais inteiros, ex.: "8000" -> R$ 8.000,00)
  const salaryLoc = page.locator('input[name="salaryExpectation"]').first();
  if (await salaryLoc.isVisible().catch(() => false)) {
    const rawSalary = String(resolveDesiredSalaryBRL(profile, job));
    await humanType(salaryLoc, rawSalary);
    repo.upsertAnswer({
      jobId: job.id,
      questionLabel: 'Pretensão salarial',
      fieldType: 'text',
      isRequired: true,
      answerValue: rawSalary,
      source: 'profile_rule',
    });
    await pauseBetweenFields();
  }

  // Dropdown customizado "País de origem *" ("Selecione o país" -> pesquisar "Brasil" -> clicar "Brasil (BR)")
  const countryTrigger = page.getByText('Selecione o país', { exact: true }).first();
  if (await countryTrigger.isVisible().catch(() => false)) {
    const searchBox = page
      .locator('input[placeholder*="Pesquisar" i]:visible, input[placeholder*="Search" i]:visible')
      .first();
    if (!(await searchBox.isVisible().catch(() => false))) {
      await countryTrigger.click().catch(() => undefined);
      await sleep(600);
    }
    if (await searchBox.isVisible().catch(() => false)) {
      await searchBox.fill('Brasil').catch(() => undefined);
      await sleep(600);
    }
    const brazilOpt = page.getByText('Brasil (BR)', { exact: true }).first();
    if (await brazilOpt.isVisible().catch(() => false)) {
      await brazilOpt.click().catch(() => undefined);
      repo.upsertAnswer({
        jobId: job.id,
        questionLabel: 'País de origem',
        fieldType: 'select',
        isRequired: true,
        answerValue: 'Brasil (BR)',
        source: 'profile_rule',
      });
      await sleep(700);
    }
  }

  // Dropdown condicional "Cidade *" ("Informe sua cidade" -> pesquisar profile.city -> selecionar 1ª opção)
  const cityTrigger = page.getByText('Informe sua cidade', { exact: true }).first();
  if (await cityTrigger.isVisible().catch(() => false)) {
    await cityTrigger.click().catch(() => undefined);
    await sleep(600);
    const citySearch = page
      .locator('input[placeholder*="Pesquisar" i]:visible, input[placeholder*="Search" i]:visible')
      .first();
    if (await citySearch.isVisible().catch(() => false)) {
      await citySearch.fill(profile.city).catch(() => undefined);
      await sleep(700);
    }
    const cityOpt = page
      .locator(`div:has-text("${profile.city}"):visible, li:has-text("${profile.city}"):visible`)
      .filter({ hasText: new RegExp(`^${profile.city}`, 'i') })
      .first();
    if (await cityOpt.isVisible().catch(() => false)) {
      await cityOpt.click().catch(() => undefined);
      repo.upsertAnswer({
        jobId: job.id,
        questionLabel: 'Cidade',
        fieldType: 'select',
        isRequired: true,
        answerValue: profile.city,
        source: 'profile_rule',
      });
      await sleep(600);
    }
  }

  // Tipo de contrato * (CLT / PJ)
  const preferredContract = profile.compensation.contractTypes[0] ?? 'CLT';
  const contractRadio = page
    .locator(`label:has-text("${preferredContract}"):visible`)
    .first();
  if (
    (await page.locator('text=/Tipo de contrato/i').count().catch(() => 0)) > 0 &&
    (await contractRadio.isVisible().catch(() => false))
  ) {
    await contractRadio.click().catch(() => undefined);
    repo.upsertAnswer({
      jobId: job.id,
      questionLabel: 'Tipo de contrato',
      fieldType: 'radio',
      isRequired: true,
      answerValue: preferredContract,
      source: 'profile_rule',
    });
    await pauseBetweenFields();
  }

  // Indicação ("Você foi indicado?" -> Não)
  const noIndicationRadio = page
    .locator('label:has(input[name="isIndication"]):has-text("Não"), label:has(input[name="isIndication"]):has-text("Nao"), label:has(input[name="isIndication"]):has-text("No")')
    .first();
  if (await noIndicationRadio.isVisible().catch(() => false)) {
    await noIndicationRadio.click().catch(() => undefined);
    await pauseBetweenFields();
  } else {
    const firstIndRadio = page.locator('input[name="isIndication"]').first();
    if (await firstIndRadio.isVisible().catch(() => false)) {
      await firstIndRadio.click({ force: true }).catch(() => undefined);
      await pauseBetweenFields();
    }
  }

  // Preenche eventuais perguntas extras customizadas na Etapa 1
  const customStep1Ok = await fillCustomInhireFields(page, repo, profile, job);
  if (!customStep1Ok) {
    return 'needs_review';
  }

  // 2. Se houver botão "Avançar" (para Etapa 2 "Diversidade / Perguntas"), aguarda validação React e clica nele
  await sleep(900);
  const nextBtn = page
    .locator('button:has-text("Avançar"):visible, button:has-text("Próximo"):visible, button:has-text("Next"):visible')
    .first();
  if (await nextBtn.isVisible().catch(() => false)) {
    await nextBtn.scrollIntoViewIfNeeded().catch(() => undefined);
    const isDisabled = await nextBtn.isDisabled().catch(() => false);
    if (!isDisabled) {
      await nextBtn.click().catch(() => undefined);
      await sleep(randomInt(1500, 2200));

      // Na Etapa 2 (Diversidade), marca "Prefiro não responder" se existir e preenche perguntas extras se houver
      const preferNotToAnswer = page
        .locator('label:has-text("Prefiro não responder"):visible, label:has-text("Prefer not to say"):visible')
        .first();
      if (await preferNotToAnswer.isVisible().catch(() => false)) {
        await preferNotToAnswer.click().catch(() => undefined);
        await sleep(500);
      }

      const customStep2Ok = await fillCustomInhireFields(page, repo, profile, job);
      if (!customStep2Ok) {
        return 'needs_review';
      }
    }
  }

  // 3. Marca o checkbox de Política de Privacidade (LGPD) — clica no input diretamente para não abrir o link dentro do label
  const privacyCheckbox = page.locator('input[name="privacyPolicy"], #privacyPolicy').first();
  if ((await privacyCheckbox.count().catch(() => 0)) > 0) {
    await privacyCheckbox.scrollIntoViewIfNeeded().catch(() => undefined);
    const checked = await privacyCheckbox.isChecked().catch(() => false);
    if (!checked) {
      await privacyCheckbox.check({ force: true }).catch(() => privacyCheckbox.click({ force: true }).catch(() => undefined));
      await sleep(700);
    }
  }

  // Checa CAPTCHA antes de finalizar
  const captchaSubmit = await detectCaptchaOnPage(page);
  if (captchaSubmit) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'inhire-captcha-submit');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: `CAPTCHA detectado antes do envio no InHire (${captchaSubmit}).`,
    });
    return 'needs_review';
  }

  const submitBtn = page
    .locator(
      'button[type="submit"]:visible, button:has-text("Continuar inscrição"):visible, button:has-text("Enviar candidatura"):visible, button:has-text("Finalizar candidatura"):visible, button:has-text("Candidatar-se para a vaga"):visible, button:has-text("Submit"):visible'
    )
    .last();

  if (!(await submitBtn.isVisible().catch(() => false))) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'inhire-no-submit');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: 'Botão de envio não encontrado no formulário InHire.',
    });
    return 'needs_review';
  }

  const submitDisabled = await submitBtn.isDisabled().catch(() => false);
  if (submitDisabled) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'inhire-submit-disabled');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: 'Botão de envio do InHire permaneceu desabilitado (algum campo obrigatório customizado faltou).',
    });
    return 'needs_review';
  }

  if (options.dryRun) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'inhire-dry-ok');
    console.log(
      `[inhire][dry-run] Formulário preenchido e botão Submit habilitado para ${job.title} — ${job.company}. Print: ${path.basename(shot)}`
    );
    return 'dry_ok';
  }

  await submitBtn.scrollIntoViewIfNeeded().catch(() => undefined);
  await submitBtn.click();
  await sleep(randomInt(3000, 4500));

  const afterText = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
  const confirmed =
    afterText.includes('candidatura enviada') ||
    afterText.includes('inscrição realizada') ||
    afterText.includes('recebemos sua candidatura') ||
    afterText.includes('obrigado por se candidatar') ||
    afterText.includes('application submitted') ||
    afterText.includes('thank you for applying');

  const shot = await saveExternalScreenshot(
    page,
    job.linkedin_job_id,
    confirmed ? 'inhire-applied' : 'inhire-needs-review'
  );

  if (!confirmed) {
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: 'Envio no InHire não exibiu confirmação explícita (pode haver etapa adicional de perguntas).',
    });
    return 'needs_review';
  }

  repo.markJobApplied(job.id, options.runId, shot);
  return 'applied';
}

async function fillCustomInhireFields(
  page: Page,
  repo: JobRepository,
  profile: CandidateProfile,
  job: JobRecord
): Promise<boolean> {
  const formLoc = page.locator('form').first();
  if (!(await formLoc.isVisible().catch(() => false))) return true;

  const inputs = formLoc.locator(
    'input[type="text"], input[type="number"], input[type="url"], input:not([type]), textarea'
  );
  const count = await inputs.count();

  for (let i = 0; i < count; i++) {
    const loc = inputs.nth(i);
    if (!(await loc.isVisible().catch(() => false))) continue;

    const meta = await loc
      .evaluate((el) => {
        const inp = el as HTMLInputElement;
        const name = inp.name || '';
        const type = (inp.getAttribute('type') ?? 'text').toLowerCase();
        const placeholder = (inp.getAttribute('placeholder') ?? '').trim();
        if (['hidden', 'file', 'submit', 'button', 'radio', 'checkbox'].includes(type)) return null;
        if (inp.disabled || inp.readOnly) return null;
        if (name.startsWith('questionsDiversity.')) return null;
        if (/^(pesquisar|search)$/i.test(placeholder)) return null;

        let rawLabel = '';
        if (inp.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(inp.id)}"]`) as HTMLElement | null;
          if (lbl) rawLabel = lbl.innerText || lbl.textContent || '';
        }
        if (!rawLabel.trim()) {
          const parent = inp.closest('div')?.parentElement as HTMLElement | null;
          const lbl = parent?.querySelector('label') as HTMLElement | null;
          if (lbl) rawLabel = lbl.innerText || lbl.textContent || '';
        }
        if (!rawLabel.trim()) {
          rawLabel = inp.getAttribute('placeholder') || inp.getAttribute('aria-label') || name;
        }

        const isRequired =
          inp.hasAttribute('required') || inp.getAttribute('aria-required') === 'true' || /\*/.test(rawLabel);

        return {
          name,
          rawLabel,
          isRequired,
          tagName: el.tagName.toLowerCase(),
          type,
        };
      })
      .catch(() => null);

    if (!meta || STANDARD_INHIRE_NAMES.has(meta.name)) continue;

    const currentValue = ((await loc.inputValue().catch(() => '')) || '').trim() || null;
    if (currentValue) continue;

    const label = cleanExternalLabel(meta.rawLabel);
    if (!label) continue;

    const field: FormField = {
      label,
      fieldType:
        meta.type === 'number'
          ? 'number'
          : meta.tagName === 'textarea'
            ? 'textarea'
            : 'text',
      isRequired: meta.isRequired,
      currentValue: null,
      locator: loc,
    };

    const resolved = await resolveFieldAnswer(field, profile, job);
    repo.upsertAnswer({
      jobId: job.id,
      questionLabel: field.label,
      fieldType: field.fieldType,
      isRequired: field.isRequired,
      answerValue: resolved.value,
      source: resolved.source,
    });

    if (resolved.source === 'unmapped') {
      if (field.isRequired) {
        const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'inhire-unmapped');
        repo.markJobOutcome(job.id, 'needs_review', {
          screenshotPath: shot,
          lastError: `InHire: campo obrigatório não mapeado: "${field.label}"`,
        });
        return false;
      }
      continue;
    }

    if (resolved.value) {
      await humanType(loc, resolved.value);
      await pauseBetweenFields();
    }
  }

  return true;
}
