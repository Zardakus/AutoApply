import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Locator, Page } from 'playwright';
import { assertHealthySession, SecurityAbortError } from '../browser/session.js';
import { detectJobPageState } from '../browser/jobState.js';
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

/**
 * O LinkedIn não deixa esta conta se candidatar (ex.: e-mail não confirmado).
 * Não é culpa da vaga: o run para e a vaga continua "queued" para a próxima vez.
 */
export class AccountBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountBlockedError';
  }
}

/**
 * Modal de candidatura: interface clássica (artdeco) e nova (SDUI), que é um <dialog>
 * com a tela "...easyapply.EasyApply" dentro.
 */
const MODAL_SELECTOR = [
  '.jobs-easy-apply-modal',
  'div[data-test-modal]',
  'div[role="dialog"].artdeco-modal',
  'dialog[open]:has([data-sdui-screen*="EasyApply"])',
  'dialog[open][data-testid="dialog"]',
].join(', ');

const MODAL_LOAD_ERROR = /erro ao carregar esta candidatura|error (loading|occurred while loading) this application/i;
const EMAIL_NOT_CONFIRMED = /confirmar seu e-mail|confirm your email/i;

export async function runEasyApplyForJob(
  context: BrowserContext,
  repo: JobRepository,
  profile: CandidateProfile,
  job: JobRecord,
  options: { dryRun: boolean; runId: number }
): Promise<RunnerOutcome> {
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(job.url, { waitUntil: 'domcontentloaded' });
  await sleep(randomInt(2200, 3500));
  await assertHealthySession(page);

  const pageState = await detectJobPageState(page);
  if (pageState !== 'open') {
    repo.markJobOutcome(job.id, pageState);
    return pageState;
  }

  const easyApplyBtn = page
    .locator(
      // O "i" torna o aria-label case-insensitive: a interface nova usa
      // "Usar a candidatura simplificada para esta vaga" (c minúsculo).
      'button.jobs-apply-button:visible, button[aria-label*="Easy Apply" i]:visible, button[aria-label*="candidatura simplificada" i]:visible'
    )
    .first();

  if (!(await easyApplyBtn.isVisible().catch(() => false))) {
    const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-no-button');
    repo.markJobOutcome(job.id, 'failed', {
      screenshotPath: shot,
      lastError: 'Botão Easy Apply visível não encontrado na página.',
    });
    throw new SelectorFailureError('Botão Easy Apply não encontrado.');
  }

  await easyApplyBtn.click();
  await sleep(randomInt(1500, 2500));

  const modal = page
    .locator(
      '.jobs-easy-apply-modal:visible, div[data-test-modal]:visible, div[role="dialog"].artdeco-modal:visible, div[role="dialog"]:visible, dialog[open]:visible'
    )
    .first();
  if (!(await modal.isVisible().catch(() => false))) {
    const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-no-modal');
    repo.markJobOutcome(job.id, 'failed', {
      screenshotPath: shot,
      lastError: 'Modal Easy Apply não abriu após clique.',
    });
    throw new SelectorFailureError('Modal Easy Apply não abriu.');
  }

  const modalInitialText = (await modal.innerText().catch(() => '')).toLowerCase();
  if (
    modalInitialText.includes('ocorreu um erro ao carregar esta candidatura') ||
    modalInitialText.includes('error loading this application')
  ) {
    const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-modal-load-error');
    await closeModalSafely(modal, page);
    const bodyText = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
    if (
      bodyText.includes('precisamos apenas confirmar seu e-mail') ||
      bodyText.includes('solicite um novo link de confirmação') ||
      bodyText.includes('confirm your email')
    ) {
      throw new SecurityAbortError(
        'aborted_captcha',
        'O LinkedIn bloqueou o carregamento do Easy Apply porque o e-mail da conta ainda não foi confirmado. Confirme o e-mail da conta no LinkedIn antes de rodar novamente.'
      );
    }
    repo.markJobOutcome(job.id, 'failed', {
      screenshotPath: shot,
      lastError: 'O LinkedIn exibiu erro ao carregar o formulário desta candidatura.',
    });
    return 'failed';
  }

  try {
    for (let step = 0; step < 12; step++) {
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
          await applyValueToField(field, resolved.value, page);
          await pauseBetweenFields();
        }
      }

      const submitBtn = modal
        .locator(
          'button[aria-label*="Submit application"]:visible, button[aria-label*="Enviar candidatura"]:visible, button:has-text("Enviar candidatura"):visible, button:has-text("Submit application"):visible'
        )
        .first();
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
          await closeModalSafely(modal, page);
          repo.markJobOutcome(job.id, 'failed', {
            screenshotPath: shot,
            lastError: 'Clique em Submit não gerou confirmação explícita pós-envio.',
          });
          return 'failed';
        }

        await dismissPostApplyModal(page);
        repo.markJobApplied(job.id, options.runId, shot);
        return 'applied';
      }

      const nextBtn = modal
        .locator(
          'button[aria-label*="Continue to next step"]:visible, button[aria-label*="Avançar para a próxima etapa"]:visible, button[aria-label*="Review your application"]:visible, button[aria-label*="Revisar sua candidatura"]:visible, button:has-text("Avançar"):visible, button:has-text("Revisar"):visible, button:has-text("Next"):visible, button:has-text("Review"):visible'
        )
        .first();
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
      await sleep(randomInt(1500, 2800));

      // Verifica se o LinkedIn exibiu erro de validação inline no passo atual
      const inlineErrorLoc = modal.locator('.artdeco-inline-feedback--error:visible').first();
      if (await inlineErrorLoc.isVisible().catch(() => false)) {
        const errText = (await inlineErrorLoc.innerText().catch(() => 'Erro de validação no formulário')).trim();
        const shot = await saveScreenshot(page, job.linkedin_job_id, 'needs-review-validation');
        await closeModalSafely(modal, page);
        repo.markJobOutcome(job.id, 'needs_review', {
          screenshotPath: shot,
          lastError: `Erro de validação do LinkedIn: "${errText}"`,
        });
        return 'needs_review';
      }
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
    .locator(
      '.jobs-document-upload-redesign-card__container--selected, input[type="radio"][name*="resume"]:checked, [aria-label*="Selected"]:has-text(".pdf"), [aria-label*="Selecionado"]:has-text(".pdf")'
    )
    .count();
  if (alreadySelected > 0) return;

  const fileInput = modal.locator('input[type="file"]').first();
  if ((await fileInput.count()) > 0 && fs.existsSync(RESUME_PATH)) {
    await fileInput.setInputFiles(RESUME_PATH);
    await sleep(randomInt(1500, 2500));
  }
}

async function applyValueToField(field: FormField, value: string, page: Page): Promise<void> {
  if (field.fieldType === 'select') {
    await field.locator.selectOption({ label: value }).catch(() => field.locator.selectOption(value));
    return;
  }
  if (field.fieldType === 'radio') {
    const escaped = value.replace(/"/g, '\\"');
    const exactLabel = field.locator.locator(`label:text-is("${escaped}")`).first();
    if (await exactLabel.isVisible().catch(() => false)) {
      await exactLabel.click();
    } else {
      await field.locator.locator(`label:has-text("${escaped}")`).first().click();
    }
    return;
  }
  if (field.fieldType === 'checkbox') {
    if (value === 'true' || /^(yes|sim)$/i.test(value)) {
      await field.locator.click();
    }
    return;
  }

  await humanType(field.locator, value);

  // Caso o campo seja um typeahead/autocomplete (ex: Cidade / Localização no LinkedIn)
  const roleAttr = (await field.locator.getAttribute('role').catch(() => '')) ?? '';
  const ariaAuto = (await field.locator.getAttribute('aria-autocomplete').catch(() => '')) ?? '';
  if (roleAttr === 'combobox' || ariaAuto === 'list' || ariaAuto === 'both') {
    await sleep(randomInt(900, 1400));
    const firstOption = page
      .locator('.basic-typeahead__selectable:visible, [role="listbox"] [role="option"]:visible')
      .first();
    if (await firstOption.isVisible().catch(() => false)) {
      await firstOption.click().catch(async () => {
        await field.locator.press('ArrowDown');
        await field.locator.press('Enter');
      });
    }
  }
}

async function waitForSubmissionConfirmation(page: Page): Promise<boolean> {
  try {
    await page
      .locator(
        'h2:has-text("Application sent"), h2:has-text("Candidatura enviada"), h3:has-text("Application sent"), h3:has-text("Candidatura enviada"), .artdeco-toast-item:has-text("sent"), .artdeco-toast-item:has-text("enviada"), .artdeco-modal__header:has-text("Candidatura enviada"), .artdeco-modal__header:has-text("Application sent")'
      )
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function dismissPostApplyModal(page: Page): Promise<void> {
  const doneBtn = page
    .locator(
      'button[aria-label="Dismiss"]:visible, button[aria-label="Fechar"]:visible, button:has-text("Done"):visible, button:has-text("Concluído"):visible'
    )
    .first();
  if (await doneBtn.isVisible().catch(() => false)) {
    await doneBtn.click().catch(() => undefined);
    await sleep(500);
  }
}

async function closeModalSafely(modal: Locator, page: Page): Promise<void> {
  const dismissBtn = modal
    .locator(
      'button[data-test-modal-close-btn], button[aria-label*="Dismiss" i], button[aria-label*="Fechar" i], button[aria-label*="Close" i], button:has(svg)'
    )
    .first();
  if (await dismissBtn.isVisible().catch(() => false)) {
    await dismissBtn.click().catch(() => undefined);
    await sleep(700);
    const discardBtn = page
      .locator(
        'button[data-control-name="discard_application_confirm_btn"], button[data-test-dialog-secondary-btn], button:has-text("Discard"), button:has-text("Descartar")'
      )
      .first();
    if (await discardBtn.isVisible().catch(() => false)) {
      await discardBtn.click().catch(() => undefined);
      await sleep(500);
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
