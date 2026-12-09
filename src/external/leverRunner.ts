import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright';
import { humanType, pauseBetweenFields, randomInt, sleep } from '../browser/humanize.js';
import { getResumePath, type CandidateProfile } from '../config/profile.js';
import type { JobRecord, JobRepository } from '../db/jobRepository.js';
import { resolveFieldAnswer } from '../applier/answerResolver.js';
import type { FormField } from '../applier/formMapper.js';
import { detectJobLanguage } from '../matcher/matchService.js';
import {
  cleanExternalLabel,
  detectCaptchaOnPage,
  saveExternalScreenshot,
} from './externalHelpers.js';
import type { ExternalOutcome } from './greenhouseRunner.js';

export async function runLeverApplication(
  page: Page,
  repo: JobRepository,
  profile: CandidateProfile,
  job: JobRecord,
  externalUrl: string,
  options: { dryRun: boolean; runId: number }
): Promise<ExternalOutcome> {
  if (!page.url().includes('lever.co')) {
    await page.goto(externalUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  }
  await sleep(randomInt(1800, 2800));

  // Se estiver na página de descrição da vaga (sem /apply), clica em "Apply for this job"
  if (!page.url().includes('/apply')) {
    const applyBtn = page
      .locator('a.postings-btn:has-text("Apply"):visible, a[href*="/apply"]:visible')
      .first();
    if (await applyBtn.isVisible().catch(() => false)) {
      await applyBtn.click();
      await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => undefined);
      await sleep(randomInt(1500, 2500));
    }
  }

  const bodyLower = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
  if (
    bodyLower.includes('this posting is closed') ||
    bodyLower.includes('sorry, we couldn\'t find anything here') ||
    bodyLower.includes('job posting is no longer available')
  ) {
    repo.markJobOutcome(job.id, 'expired');
    return 'expired';
  }

  const captchaBefore = await detectCaptchaOnPage(page);
  if (captchaBefore) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'lever-captcha');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: `CAPTCHA detectado no Lever (${captchaBefore}). Abra o link no Dashboard para concluir manualmente.`,
    });
    return 'needs_review';
  }

  const formLoc = page.locator('form#application-form, form[action*="apply"], form').first();
  if (!(await formLoc.isVisible().catch(() => false))) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'lever-no-form');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: 'Formulário de candidatura do Lever não encontrado.',
    });
    return 'needs_review';
  }

  // 1. Upload de currículo no idioma da vaga
  const jobLang = detectJobLanguage(job);
  const resumePath = getResumePath(jobLang);
  if (fs.existsSync(resumePath)) {
    const resumeInput = formLoc.locator('input[name="resume"], input[type="file"]').first();
    if ((await resumeInput.count().catch(() => 0)) > 0) {
      await resumeInput.setInputFiles(resumePath).catch(() => undefined);
      console.log(`[lever] Currículo (${jobLang}) anexado: ${path.basename(resumePath)}`);
      await sleep(randomInt(2200, 3500)); // Lever faz auto-parse do PDF e pode preencher campos padrão
    }
  }

  // 2. Campos padrão do Lever
  const standardFields: Array<{ selector: string; value: string | undefined; label: string }> = [
    { selector: 'input[name="name"]', value: profile.fullName, label: 'Full name' },
    { selector: 'input[name="email"]', value: profile.email, label: 'Email' },
    { selector: 'input[name="phone"]', value: `${profile.phoneCountryCode} ${profile.phoneNumber}`, label: 'Phone' },
    { selector: 'input[name="location"]', value: `${profile.city}, ${profile.state}, ${profile.country}`, label: 'Location' },
    { selector: 'input[name="org"]', value: profile.fixedAnswers['currentCompany'] ?? 'LG Lugar de Gente', label: 'Current company' },
    { selector: 'input[name="urls[LinkedIn]"]', value: profile.linkedinUrl, label: 'LinkedIn URL' },
    { selector: 'input[name="urls[GitHub]"]', value: profile.githubUrl, label: 'GitHub URL' },
  ];

  for (const sf of standardFields) {
    if (!sf.value) continue;
    const loc = formLoc.locator(sf.selector).first();
    if (!(await loc.isVisible().catch(() => false))) continue;
    await humanType(loc, sf.value);
    repo.upsertAnswer({
      jobId: job.id,
      questionLabel: sf.label,
      fieldType: 'text',
      isRequired: true,
      answerValue: sf.value,
      source: 'profile_rule',
    });
    await pauseBetweenFields();
  }

  // 3. Perguntas customizadas em .application-question
  const customFields = await extractLeverCustomFields(formLoc);
  for (const field of customFields) {
    const resolved = await resolveFieldAnswer(field, profile, job);
    repo.upsertAnswer({
      jobId: job.id,
      questionLabel: field.label,
      fieldType: field.fieldType,
      isRequired: field.isRequired,
      options: field.options,
      answerValue: resolved.value,
      source: resolved.source,
    });

    if (resolved.source === 'unmapped') {
      if (field.isRequired) {
        const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'lever-unmapped');
        repo.markJobOutcome(job.id, 'needs_review', {
          screenshotPath: shot,
          lastError: `Lever: campo obrigatório não mapeado: "${field.label}"`,
        });
        return 'needs_review';
      }
      continue;
    }

    if (resolved.source !== 'prefilled' && resolved.value) {
      await fillLeverField(field, resolved.value);
      await pauseBetweenFields();
    }
  }

  // Checa CAPTCHA (Lever frequentemente usa hCaptcha antes de submit)
  const captchaSubmit = await detectCaptchaOnPage(page);
  if (captchaSubmit) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'lever-captcha-submit');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: `CAPTCHA detectado antes do envio no Lever (${captchaSubmit}).`,
    });
    return 'needs_review';
  }

  const submitBtn = formLoc
    .locator('#btn-submit:visible, button[type="submit"]:visible, button:has-text("Submit application"):visible')
    .first();
  if (!(await submitBtn.isVisible().catch(() => false))) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'lever-no-submit');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: 'Botão Submit não encontrado no Lever.',
    });
    return 'needs_review';
  }

  if (options.dryRun) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'lever-dry-ok');
    console.log(`[lever][dry-run] Formulário preenchido até Submit para ${job.title} — ${job.company}. Print: ${path.basename(shot)}`);
    return 'dry_ok';
  }

  await submitBtn.scrollIntoViewIfNeeded().catch(() => undefined);
  await submitBtn.click();
  await sleep(randomInt(3000, 4500));

  const afterText = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
  const confirmed =
    afterText.includes('application submitted') ||
    afterText.includes('thank you for applying') ||
    afterText.includes('thanks for applying') ||
    page.url().includes('/thanks');

  const shot = await saveExternalScreenshot(
    page,
    job.linkedin_job_id,
    confirmed ? 'lever-applied' : 'lever-needs-review'
  );

  if (!confirmed) {
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: 'Envio no Lever não gerou confirmação explícita (possível hCaptcha ou validação).',
    });
    return 'needs_review';
  }

  repo.markJobApplied(job.id, options.runId, shot);
  return 'applied';
}

async function extractLeverCustomFields(formLoc: Locator): Promise<FormField[]> {
  const fields: FormField[] = [];
  const questions = formLoc.locator('li.application-question');
  const count = await questions.count();

  for (let i = 0; i < count; i++) {
    const qLoc = questions.nth(i);
    if (!(await qLoc.isVisible().catch(() => false))) continue;

    // Ignora campos padrão já tratados acima
    const hasStandardName = await qLoc
      .locator('input[name="name"], input[name="email"], input[name="phone"], input[name="org"], input[name="location"], input[name^="urls["], input[name="resume"]')
      .count()
      .catch(() => 0);
    if (hasStandardName > 0) continue;

    const rawLabel = (await qLoc.locator('.application-label, label').first().innerText().catch(() => '')).trim();
    const label = cleanExternalLabel(rawLabel);
    if (!label) continue;
    const isRequired =
      /\*/.test(rawLabel) || (await qLoc.locator('.required, [required]').count().catch(() => 0)) > 0;

    const selectLoc = qLoc.locator('select').first();
    if (await selectLoc.isVisible().catch(() => false)) {
      const options = (await selectLoc.locator('option').allInnerTexts())
        .map((o) => o.trim())
        .filter((o) => o && !/^(select|please select|--)/i.test(o));
      const rawVal = ((await selectLoc.inputValue().catch(() => '')) || '').trim();
      fields.push({
        label,
        fieldType: 'select',
        isRequired,
        currentValue: rawVal || null,
        options,
        locator: selectLoc,
      });
      continue;
    }

    const radioCount = await qLoc.locator('input[type="radio"]').count().catch(() => 0);
    if (radioCount > 0) {
      const options = (await qLoc.locator('input[type="radio"]').evaluateAll((els) =>
        els.map((el) => {
          const parent = el.closest('label') as HTMLElement | null;
          return (parent?.innerText || (el as HTMLInputElement).value || '').trim();
        })
      ).catch(() => [] as string[])).filter(Boolean);
      const checked = await qLoc.locator('input[type="radio"]:checked').count().catch(() => 0);
      fields.push({
        label,
        fieldType: 'radio',
        isRequired,
        currentValue: checked > 0 ? '__checked__' : null,
        options,
        locator: qLoc,
      });
      continue;
    }

    const textareaLoc = qLoc.locator('textarea').first();
    if (await textareaLoc.isVisible().catch(() => false)) {
      const val = ((await textareaLoc.inputValue().catch(() => '')) || '').trim() || null;
      fields.push({
        label,
        fieldType: 'textarea',
        isRequired,
        currentValue: val,
        locator: textareaLoc,
      });
      continue;
    }

    const textLoc = qLoc.locator('input[type="text"], input[type="number"], input[type="url"], input:not([type])').first();
    if (await textLoc.isVisible().catch(() => false)) {
      const val = ((await textLoc.inputValue().catch(() => '')) || '').trim() || null;
      fields.push({
        label,
        fieldType: 'text',
        isRequired,
        currentValue: val,
        locator: textLoc,
      });
    }
  }

  return fields;
}

async function fillLeverField(field: FormField, value: string): Promise<void> {
  if (field.fieldType === 'select') {
    await field.locator.selectOption({ label: value }).catch(() => field.locator.selectOption(value));
    return;
  }
  if (field.fieldType === 'radio') {
    const escaped = value.replace(/"/g, '\\"');
    const lbl = field.locator.locator(`label:has-text("${escaped}")`).first();
    if (await lbl.isVisible().catch(() => false)) {
      await lbl.click();
    }
    return;
  }
  await humanType(field.locator, value);
}
