import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Locator, Page } from 'playwright';
import { assertHealthySession } from '../browser/session.js';
import { humanType, pauseBetweenFields, randomInt, sleep } from '../browser/humanize.js';
import { RESUME_PATH, type CandidateProfile } from '../config/profile.js';
import type { JobRecord, JobRepository } from '../db/jobRepository.js';
import { resolveFieldAnswer } from './answerResolver.js';
import { extractModalFields, type FormField } from './formMapper.js';

export type RunnerOutcome = 'applied' | 'dry_ok' | 'needs_review' | 'already_applied' | 'expired' | 'failed';

export class SelectorFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SelectorFailureError';
  }
}

export async function runEasyApplyForJob(
  context: BrowserContext,
  repo: JobRepository,
  profile: CandidateProfile,
  job: JobRecord,
  options: { dryRun: boolean; runId: number }
): Promise<RunnerOutcome> {
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(job.url, { waitUntil: 'domcontentloaded' });
  await sleep(randomInt(2000, 3500));
  await assertHealthySession(page);

  const mainText = (await page.locator('main').innerText().catch(() => '')).toLowerCase();
  if (mainText.includes('no longer accepting applications') || mainText.includes('não aceita mais candidaturas')) {
    repo.markJobOutcome(job.id, 'expired');
    return 'expired';
  }
  if (mainText.includes('candidatou-se') || mainText.includes('applied ')) {
    repo.markJobOutcome(job.id, 'already_applied');
    return 'already_applied';
  }

  const easyApplyBtn = page.locator('button.jobs-apply-button:has-text("Easy Apply"), button.jobs-apply-button:has-text("Candidatura simplificada")').first();
  if (!(await easyApplyBtn.isVisible().catch(() => false))) {
    const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-no-button');
    repo.markJobOutcome(job.id, 'failed', {
      screenshotPath: shot,
      lastError: 'Botão Easy Apply não encontrado na página.',
    });
    throw new SelectorFailureError('Botão Easy Apply não encontrado.');
  }

  await easyApplyBtn.click();
  await sleep(randomInt(1500, 2500));

  const modal = page.locator('.jobs-easy-apply-modal, div[role="dialog"]').first();
  if (!(await modal.isVisible().catch(() => false))) {
    const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-no-modal');
    repo.markJobOutcome(job.id, 'failed', {
      screenshotPath: shot,
      lastError: 'Modal Easy Apply não abriu após clique.',
    });
    throw new SelectorFailureError('Modal Easy Apply não abriu.');
  }

  try {
    for (let step = 0; step < 10; step++) {
      await handleResumeIfNeeded(modal);

      const fields = await extractModalFields(modal);
      for (const field of fields) {
        const resolved = await resolveFieldAnswer(field, profile);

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
            const shot = await saveScreenshot(page, job.linkedin_job_id, 'needs-review');
            await closeModalSafely(modal, page);
            repo.markJobOutcome(job.id, 'needs_review', {
              screenshotPath: shot,
              lastError: `Campo obrigatório não mapeado: "${field.label}"`,
            });
            return 'needs_review';
          }
          continue;
        }

        if (resolved.source !== 'prefilled' && resolved.value) {
          await applyValueToField(field, resolved.value);
          await pauseBetweenFields();
        }
      }

      const submitBtn = modal.locator('button[aria-label*="Submit"], button:has-text("Enviar candidatura"), button:has-text("Submit application")').first();
      if (await submitBtn.isVisible().catch(() => false)) {
        if (options.dryRun) {
          console.log(`[dry-run] Modal preenchido até Submit para ${job.title} — ${job.company}. Encerrando sem enviar.`);
          await closeModalSafely(modal, page);
          return 'dry_ok';
        }

        await submitBtn.click();
        const confirmed = await waitForSubmissionConfirmation(page);
        const shot = await saveScreenshot(page, job.linkedin_job_id, confirmed ? 'applied' : 'failed-confirm');

        if (!confirmed) {
          repo.markJobOutcome(job.id, 'failed', {
            screenshotPath: shot,
            lastError: 'Clique em Submit não gerou confirmação explícita pós-envio.',
          });
          return 'failed';
        }

        repo.markJobApplied(job.id, options.runId, shot);
        return 'applied';
      }

      const nextBtn = modal.locator('button[aria-label*="Continue"], button[aria-label*="Review"], button:has-text("Avançar"), button:has-text("Revisar"), button:has-text("Next"), button:has-text("Review")').first();
      if (!(await nextBtn.isVisible().catch(() => false))) {
        const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-stuck');
        await closeModalSafely(modal, page);
        repo.markJobOutcome(job.id, 'failed', {
          screenshotPath: shot,
          lastError: 'Botão de avançar/enviar não localizado no passo atual do modal.',
        });
        return 'failed';
      }

      await nextBtn.click();
      await sleep(randomInt(1500, 3000));
    }

    const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-max-steps');
    await closeModalSafely(modal, page);
    repo.markJobOutcome(job.id, 'failed', {
      screenshotPath: shot,
      lastError: 'Limite máximo de passos do modal atingido.',
    });
    return 'failed';
  } catch (error) {
    const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-exception');
    await closeModalSafely(modal, page);
    repo.markJobOutcome(job.id, 'failed', {
      screenshotPath: shot,
      lastError: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

async function handleResumeIfNeeded(modal: Locator): Promise<void> {
  const alreadySelected = await modal
    .locator('.jobs-document-upload-redesign-card__container--selected, input[type="radio"][name*="resume"]:checked')
    .count();
  if (alreadySelected > 0) return;

  const fileInput = modal.locator('input[type="file"]').first();
  if ((await fileInput.count()) > 0 && fs.existsSync(RESUME_PATH)) {
    await fileInput.setInputFiles(RESUME_PATH);
    await sleep(randomInt(1500, 2500));
  }
}

async function applyValueToField(field: FormField, value: string): Promise<void> {
  if (field.fieldType === 'select') {
    await field.locator.selectOption({ label: value }).catch(() => field.locator.selectOption(value));
    return;
  }
  if (field.fieldType === 'radio') {
    await field.locator.locator(`label:has-text("${value.replace(/"/g, '\"')}")`).first().click();
    return;
  }
  await humanType(field.locator, value);
}

async function waitForSubmissionConfirmation(page: Page): Promise<boolean> {
  try {
    await page
      .locator(
        'h2:has-text("Application sent"), h2:has-text("Candidatura enviada"), .artdeco-toast-item:has-text("sent"), .artdeco-toast-item:has-text("enviada")'
      )
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function closeModalSafely(modal: Locator, page: Page): Promise<void> {
  const dismissBtn = modal.locator('button[aria-label="Dismiss"], button[aria-label="Fechar"]').first();
  if (await dismissBtn.isVisible().catch(() => false)) {
    await dismissBtn.click().catch(() => undefined);
    await sleep(600);
    const discardBtn = page.locator('button:has-text("Discard"), button:has-text("Descartar")').first();
    if (await discardBtn.isVisible().catch(() => false)) {
      await discardBtn.click().catch(() => undefined);
    }
  }
}

async function saveScreenshot(page: Page, jobId: string, tag: string): Promise<string> {
  const dir = path.resolve(process.cwd(), 'logs', 'screenshots');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${Date.now()}-${jobId}-${tag}.png`);
  await page.screenshot({ path: filePath, fullPage: false }).catch(() => undefined);
  return filePath;
}
