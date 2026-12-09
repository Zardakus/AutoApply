import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright';
import { humanType, pauseBetweenFields, randomInt, sleep } from '../browser/humanize.js';
import {
  getCoverLetterPath,
  getResumePath,
  type CandidateProfile,
  type JobLanguage,
} from '../config/profile.js';
import type { JobRecord, JobRepository } from '../db/jobRepository.js';
import { resolveFieldAnswer } from '../applier/answerResolver.js';
import type { FormField } from '../applier/formMapper.js';
import { detectJobLanguage } from '../matcher/matchService.js';
import {
  cleanExternalLabel,
  detectCaptchaOnPage,
  saveExternalScreenshot,
} from './externalHelpers.js';

export type ExternalOutcome =
  | 'applied'
  | 'dry_ok'
  | 'needs_review'
  | 'already_applied'
  | 'expired'
  | 'unsupported_ats'
  | 'failed';

export async function runGreenhouseApplication(
  page: Page,
  repo: JobRepository,
  profile: CandidateProfile,
  job: JobRecord,
  externalUrl: string,
  options: { dryRun: boolean; runId: number }
): Promise<ExternalOutcome> {
  if (!page.url().includes('greenhouse.io')) {
    await page.goto(externalUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  }
  await sleep(randomInt(2000, 3200));

  // Verifica se a vaga foi encerrada no Greenhouse
  const bodyLower = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
  if (
    bodyLower.includes('this job is no longer open') ||
    bodyLower.includes('sorry, but we couldn\'t find that page') ||
    bodyLower.includes('no longer accepting applications')
  ) {
    repo.markJobOutcome(job.id, 'expired');
    return 'expired';
  }

  // Alguns boards Greenhouse exibem botão "Apply" / "Apply for this job" antes do formulário
  const applyAnchor = page
    .locator('a:has-text("Apply for this job"):visible, button:has-text("Apply for this job"):visible, button:has-text("Apply"):visible')
    .first();
  const formLoc = page.locator('#application_form, form[action*="greenhouse"], form').first();
  if (!(await formLoc.isVisible().catch(() => false)) && (await applyAnchor.isVisible().catch(() => false))) {
    await applyAnchor.click().catch(() => undefined);
    await sleep(randomInt(1200, 2000));
  }

  const captchaBefore = await detectCaptchaOnPage(page);
  if (captchaBefore) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'gh-captcha');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: `CAPTCHA detectado no Greenhouse (${captchaBefore}). Abra o link no Dashboard para concluir manualmente.`,
    });
    return 'needs_review';
  }

  if (!(await formLoc.isVisible().catch(() => false))) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'gh-no-form');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: 'Formulário de candidatura do Greenhouse não localizado na página.',
    });
    return 'needs_review';
  }

  const jobLang = detectJobLanguage(job);
  await uploadGreenhouseDocuments(formLoc, jobLang);

  // Extrai todos os campos visíveis do formulário Greenhouse (clássico e React)
  const fields = await extractGreenhouseFields(formLoc);

  for (const field of fields) {
    // Pula seções opcionais de diversidade/EEOC
    if (
      !field.isRequired &&
      /\b(gender|race|ethnicity|veteran|disability|hispanic|latino|demographic|pronoun)\b/i.test(
        field.label
      )
    ) {
      continue;
    }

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
        const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'gh-unmapped');
        repo.markJobOutcome(job.id, 'needs_review', {
          screenshotPath: shot,
          lastError: `Greenhouse: campo obrigatório não mapeado: "${field.label}"`,
        });
        return 'needs_review';
      }
      continue;
    }

    if (resolved.source !== 'prefilled' && resolved.value) {
      await fillGreenhouseField(field, resolved.value, page, profile);
      await pauseBetweenFields();
    }
  }

  // Checa novamente CAPTCHA antes do envio final
  const captchaSubmit = await detectCaptchaOnPage(page);
  if (captchaSubmit) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'gh-captcha-submit');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: `CAPTCHA presente antes do envio no Greenhouse (${captchaSubmit}).`,
    });
    return 'needs_review';
  }

  const submitBtn = formLoc
    .locator(
      '#submit_app:visible, button[type="submit"]:visible, input[type="submit"]:visible, button:has-text("Submit application"):visible, button:has-text("Submit Application"):visible'
    )
    .first();

  if (!(await submitBtn.isVisible().catch(() => false))) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'gh-no-submit');
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: 'Botão de envio não encontrado no formulário Greenhouse.',
    });
    return 'needs_review';
  }

  if (options.dryRun) {
    const shot = await saveExternalScreenshot(page, job.linkedin_job_id, 'gh-dry-ok');
    console.log(`[greenhouse][dry-run] Formulário preenchido até Submit para ${job.title} — ${job.company}. Print: ${path.basename(shot)}`);
    return 'dry_ok';
  }

  await submitBtn.scrollIntoViewIfNeeded().catch(() => undefined);
  await submitBtn.click();
  await sleep(randomInt(3000, 4500));

  const confirmed = await waitForGreenhouseConfirmation(page);
  const shot = await saveExternalScreenshot(
    page,
    job.linkedin_job_id,
    confirmed ? 'gh-applied' : 'gh-needs-review'
  );

  if (!confirmed) {
    const captchaAfter = await detectCaptchaOnPage(page);
    repo.markJobOutcome(job.id, 'needs_review', {
      screenshotPath: shot,
      lastError: captchaAfter
        ? `CAPTCHA disparado após envio no Greenhouse (${captchaAfter}).`
        : 'Envio no Greenhouse não gerou confirmação explícita (verifique print/validação).',
    });
    return 'needs_review';
  }

  repo.markJobApplied(job.id, options.runId, shot);
  return 'applied';
}

async function uploadGreenhouseDocuments(formLoc: Locator, jobLang: JobLanguage): Promise<void> {
  const resumePath = getResumePath(jobLang);
  if (fs.existsSync(resumePath)) {
    const resumeInput = formLoc
      .locator(
        'input[type="file"][id*="resume" i], input[type="file"][name*="resume" i], input[type="file"][aria-label*="resume" i], #s3_upload_for_resume input[type="file"]'
      )
      .first();
    if ((await resumeInput.count().catch(() => 0)) > 0) {
      await resumeInput.setInputFiles(resumePath).catch(() => undefined);
      console.log(`[greenhouse] Currículo (${jobLang}) anexado: ${path.basename(resumePath)}`);
      await sleep(randomInt(1500, 2400));
    } else {
      const anyFile = formLoc.locator('input[type="file"]').first();
      if ((await anyFile.count().catch(() => 0)) > 0) {
        await anyFile.setInputFiles(resumePath).catch(() => undefined);
        console.log(`[greenhouse] Currículo (${jobLang}) anexado no input[file] padrão: ${path.basename(resumePath)}`);
        await sleep(randomInt(1500, 2400));
      }
    }
  }

  const coverPath = getCoverLetterPath(jobLang);
  if (coverPath && fs.existsSync(coverPath)) {
    const coverInput = formLoc
      .locator(
        'input[type="file"][id*="cover" i], input[type="file"][name*="cover" i], input[type="file"][aria-label*="cover" i]'
      )
      .first();
    if ((await coverInput.count().catch(() => 0)) > 0) {
      await coverInput.setInputFiles(coverPath).catch(() => undefined);
      console.log(`[greenhouse] Cover letter (${jobLang}) anexada: ${path.basename(coverPath)}`);
      await sleep(randomInt(1000, 1800));
    }
  }
}

async function extractGreenhouseFields(formLoc: Locator): Promise<FormField[]> {
  const fields: FormField[] = [];

  // 1. Text / Email / Tel / Number / Textarea (exclui inputs ocultos de validação do React-Select)
  const inputs = formLoc.locator(
    'input[type="text"]:not([aria-hidden="true"]):not([tabindex="-1"]), input[type="email"]:not([aria-hidden="true"]):not([tabindex="-1"]), input[type="tel"]:not([aria-hidden="true"]):not([tabindex="-1"]), input[type="url"]:not([aria-hidden="true"]):not([tabindex="-1"]), input[type="number"]:not([aria-hidden="true"]):not([tabindex="-1"]), input:not([type]):not([aria-hidden="true"]):not([tabindex="-1"]), textarea:not([aria-hidden="true"]):not([tabindex="-1"])'
  );
  const inputCount = await inputs.count();
  for (let i = 0; i < inputCount; i++) {
    const loc = inputs.nth(i);
    if (!(await loc.isVisible().catch(() => false))) continue;

    const meta = await loc
      .evaluate((el) => {
        const input = el as HTMLInputElement;
        const type = (input.getAttribute('type') ?? 'text').toLowerCase();
        if (['hidden', 'file', 'submit', 'button', 'radio', 'checkbox'].includes(type)) return null;
        if (input.readOnly || input.disabled) return null;
        if (
          input.getAttribute('aria-hidden') === 'true' ||
          input.getAttribute('tabindex') === '-1' ||
          (input.className && input.className.includes('requiredInput'))
        ) {
          return null;
        }

        let rawLabel = '';
        if (input.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(input.id)}"]`) as HTMLElement | null;
          if (lbl) rawLabel = lbl.innerText || lbl.textContent || '';
        }
        if (!rawLabel.trim()) {
          const parentLbl = input.closest('label') as HTMLElement | null;
          if (parentLbl) rawLabel = parentLbl.innerText || parentLbl.textContent || '';
        }
        if (!rawLabel.trim()) {
          const fieldContainer = input.closest('.field, .input-wrapper, [class*="field"]') as HTMLElement | null;
          const lbl = fieldContainer?.querySelector('label') as HTMLElement | null;
          if (lbl) rawLabel = lbl.innerText || lbl.textContent || '';
        }
        if (!rawLabel.trim()) {
          rawLabel = input.getAttribute('aria-label') || input.getAttribute('placeholder') || input.name || '';
        }

        const isRequired =
          input.hasAttribute('required') ||
          input.getAttribute('aria-required') === 'true' ||
          /\*/.test(rawLabel);

        const isCombobox =
          input.getAttribute('role') === 'combobox' ||
          input.getAttribute('aria-autocomplete') === 'list' ||
          Boolean(input.closest('[class*="select__control"]'));

        return {
          id: input.id || null,
          rawLabel,
          isRequired,
          tagName: el.tagName.toLowerCase(),
          type,
          isCombobox,
        };
      })
      .catch(() => null);

    if (!meta) continue;
    const label = cleanExternalLabel(meta.rawLabel);
    if (!label) continue;
    const stableLoc = meta.id
      ? formLoc.locator(`[id="${meta.id.replace(/"/g, '\\"')}"]`).first()
      : loc;
    const currentValue = ((await stableLoc.inputValue().catch(() => '')) || '').trim() || null;

    fields.push({
      label,
      fieldType:
        meta.type === 'number'
          ? 'number'
          : meta.tagName === 'textarea'
            ? 'textarea'
            : 'text',
      isRequired: meta.isRequired,
      currentValue,
      locator: stableLoc,
    });
  }

  // 2. Native <select>
  const selects = formLoc.locator('select');
  const selectCount = await selects.count();
  for (let i = 0; i < selectCount; i++) {
    const loc = selects.nth(i);
    if (!(await loc.isVisible().catch(() => false))) continue;

    const meta = await loc
      .evaluate((el) => {
        const sel = el as HTMLSelectElement;
        if (sel.disabled) return null;
        let rawLabel = '';
        if (sel.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(sel.id)}"]`) as HTMLElement | null;
          if (lbl) rawLabel = lbl.innerText || lbl.textContent || '';
        }
        if (!rawLabel.trim()) {
          const container = sel.closest('.field, [class*="field"]') as HTMLElement | null;
          const lbl = container?.querySelector('label') as HTMLElement | null;
          if (lbl) rawLabel = lbl.innerText || lbl.textContent || '';
        }
        if (!rawLabel.trim()) rawLabel = sel.getAttribute('aria-label') || sel.name || '';
        const isRequired =
          sel.hasAttribute('required') || sel.getAttribute('aria-required') === 'true' || /\*/.test(rawLabel);
        return { rawLabel, isRequired };
      })
      .catch(() => null);

    if (!meta) continue;
    const label = cleanExternalLabel(meta.rawLabel);
    if (!label) continue;

    const options = (await loc.locator('option').allInnerTexts())
      .map((o) => o.trim())
      .filter((o) => o && !/^(please select|select\.\.\.|selecione|--)/i.test(o));

    const rawVal = ((await loc.inputValue().catch(() => '')) || '').trim();
    const currentValue = !rawVal || /^(please select|select|--)/i.test(rawVal) ? null : rawVal;

    fields.push({
      label,
      fieldType: 'select',
      isRequired: meta.isRequired,
      currentValue,
      options,
      locator: loc,
    });
  }

  // 3. Checkboxes (consentimento / termos)
  const checkboxes = formLoc.locator('input[type="checkbox"]');
  const cbCount = await checkboxes.count();
  for (let i = 0; i < cbCount; i++) {
    const loc = checkboxes.nth(i);
    if (!(await loc.isVisible().catch(() => false))) continue;
    const meta = await loc
      .evaluate((el) => {
        const cb = el as HTMLInputElement;
        let rawLabel = '';
        if (cb.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(cb.id)}"]`) as HTMLElement | null;
          if (lbl) rawLabel = lbl.innerText || lbl.textContent || '';
        }
        if (!rawLabel.trim()) {
          const parentLbl = cb.closest('label') as HTMLElement | null;
          if (parentLbl) rawLabel = parentLbl.innerText || parentLbl.textContent || '';
        }
        const isRequired =
          cb.hasAttribute('required') || cb.getAttribute('aria-required') === 'true' || /\*/.test(rawLabel);
        return { rawLabel, isRequired, checked: cb.checked };
      })
      .catch(() => null);

    if (!meta) continue;
    const label = cleanExternalLabel(meta.rawLabel);
    if (!label) continue;

    fields.push({
      label,
      fieldType: 'checkbox',
      isRequired: meta.isRequired,
      currentValue: meta.checked ? 'true' : null,
      options: ['true', 'false'],
      locator: loc,
    });
  }

  return fields;
}

async function fillGreenhouseField(
  field: FormField,
  value: string,
  page: Page,
  profile: CandidateProfile
): Promise<void> {
  if (field.fieldType === 'select') {
    await field.locator.selectOption({ label: value }).catch(() => field.locator.selectOption(value));
    return;
  }
  if (field.fieldType === 'checkbox') {
    if (value === 'true' || /^(yes|sim)$/i.test(value)) {
      await field.locator.check({ force: true }).catch(() => field.locator.click({ force: true }));
    }
    return;
  }

  const role = (await field.locator.getAttribute('role').catch(() => '')) ?? '';
  const isLocation = /\b(city|cidade|location|localiza[çc][aã]o)\b/i.test(field.label);
  const isCountry = /^country$|^pa[ií]s$/i.test(field.label.replace(/\*+$/, '').trim());
  const typedValue = isCountry && /^brasil$/i.test(value) ? 'Brazil' : value;
  await humanType(field.locator, typedValue);

  if (role === 'combobox' || isLocation || isCountry) {
    await sleep(randomInt(800, 1200));
    const opt = page
      .locator('[role="listbox"] [role="option"]:visible, [class*="select__option"]:visible')
      .first();
    if (await opt.isVisible().catch(() => false)) {
      await opt.click().catch(async () => {
        await field.locator.press('ArrowDown');
        await field.locator.press('Enter');
      });
    } else if (isLocation && value.includes(',')) {
      await humanType(field.locator, profile.city);
      await sleep(900);
      const opt2 = page
        .locator('[role="listbox"] [role="option"]:visible, [class*="select__option"]:visible')
        .first();
      if (await opt2.isVisible().catch(() => false)) {
        await opt2.click().catch(() => undefined);
      }
    }
  }
}

async function waitForGreenhouseConfirmation(page: Page): Promise<boolean> {
  const text = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
  return (
    text.includes('thank you for applying') ||
    text.includes('application has been submitted') ||
    text.includes('application submitted') ||
    text.includes('application received') ||
    text.includes('we have received your application') ||
    text.includes('recebemos sua candidatura') ||
    text.includes('candidatura enviada') ||
    page.url().includes('/confirmation')
  );
}
