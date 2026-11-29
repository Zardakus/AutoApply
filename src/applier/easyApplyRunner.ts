import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Locator, Page } from 'playwright';
import { assertHealthySession } from '../browser/session.js';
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
const SDUI_VALIDATION_ERROR =
  /curr[íi]culo obrigat[óo]rio|resume is required|(este )?campo ([ée] )?obrigat[óo]rio|this field is required|insira um(a)? .*v[áa]lid|enter a valid|please enter|selecione uma op[çc][ãa]o|please make a selection/i;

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

  // Seletor específico: um "div[role=dialog]" genérico pegaria outras sobreposições (ex.: chat de mensagens).
  const modal = page.locator(MODAL_SELECTOR).first();
  await modal.waitFor({ state: 'visible', timeout: 8_000 }).catch(() => undefined);
  await sleep(randomInt(1500, 2500));
  if (!(await modal.isVisible().catch(() => false))) {
    const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-no-modal');
    repo.markJobOutcome(job.id, 'failed', {
      screenshotPath: shot,
      lastError: 'Modal Easy Apply não abriu após clique.',
    });
    throw new SelectorFailureError('Modal Easy Apply não abriu.');
  }

  // O modal abriu, mas o LinkedIn pode recusar carregar o formulário.
  const modalInitialText = await modal.innerText().catch(() => '');
  if (MODAL_LOAD_ERROR.test(modalInitialText)) {
    const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-modal-load-error');
    await closeModalSafely(modal, page);
    const bodyText = await page.locator('body').innerText().catch(() => '');
    if (EMAIL_NOT_CONFIRMED.test(bodyText)) {
      // A vaga não é marcada: continua "queued" para quando a conta estiver liberada.
      throw new AccountBlockedError(
        'O LinkedIn não carrega o formulário de candidatura porque o e-mail da conta não foi confirmado. ' +
          'Confirme o e-mail (aviso no topo do LinkedIn) e rode de novo; as vagas continuam na fila.'
      );
    }
    repo.markJobOutcome(job.id, 'failed', {
      screenshotPath: shot,
      lastError: 'O LinkedIn exibiu erro ao carregar o formulário desta candidatura.',
    });
    return 'failed';
  }

  try {
    let sameStepCount = 0;
    let resumeHandled = false;

    // Na interface SDUI, o LinkedIn coloca ~1 pergunta por página (chegando a 12-15 páginas por vaga).
    for (let step = 0; step < 25; step++) {
      if (!resumeHandled) {
        resumeHandled = await handleResumeIfNeeded(modal, page, false);
      }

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

      // Na etapa final "Revise sua candidatura" / "Review your application", o botão Enviar fica no fim do scroll
      const rawSubmitBtn = modal
        .locator(
          'button[aria-label*="Submit application" i], button[aria-label*="Enviar candidatura" i], button:has-text("Enviar candidatura"), button:has-text("Submit application")'
        )
        .first();
      if ((await rawSubmitBtn.count().catch(() => 0)) > 0) {
        await rawSubmitBtn.scrollIntoViewIfNeeded().catch(() => undefined);
        await sleep(300);
      }

      const submitBtn = modal
        .locator(
          'button[aria-label*="Submit application" i]:visible, button[aria-label*="Enviar candidatura" i]:visible, button:has-text("Enviar candidatura"):visible, button:has-text("Submit application"):visible'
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

      // Na interface SDUI em português, o botão "Review" na penúltima etapa chama-se "Avaliar"
      const nextBtn = modal
        .locator(
          'button[aria-label*="Continue to next step" i]:visible, button[aria-label*="Avançar para a próxima etapa" i]:visible, button[aria-label*="Review your application" i]:visible, button[aria-label*="Revisar sua candidatura" i]:visible, button[aria-label*="Avaliar" i]:visible, button:has-text("Avançar"):visible, button:has-text("Revisar"):visible, button:has-text("Avaliar"):visible, button:has-text("Next"):visible, button:has-text("Review"):visible'
        )
        .first();
      if (!(await nextBtn.isVisible().catch(() => false))) {
        const shot = await saveScreenshot(page, job.linkedin_job_id, 'failed-stuck');
        await closeModalSafely(modal, page);
        repo.markJobOutcome(job.id, 'failed', {
          screenshotPath: shot,
          lastError: 'Botão de avançar/revisar/enviar não localizado no passo atual do modal.',
        });
        return 'failed';
      }

      const stepSignatureBefore = await getModalStepSignature(modal, fields);

      await nextBtn.click();
      await sleep(randomInt(1500, 2800));

      // 1. Verifica erro de validação inline (interface clássica e nova SDUI)
      const validationError = await detectModalValidationError(modal);
      if (validationError) {
        if (/curr[íi]culo|resume/i.test(validationError) && sameStepCount === 0) {
          sameStepCount++;
          resumeHandled = await handleResumeIfNeeded(modal, page, true);
          continue;
        }

        const shot = await saveScreenshot(page, job.linkedin_job_id, 'needs-review-validation');
        await closeModalSafely(modal, page);
        repo.markJobOutcome(job.id, 'needs_review', {
          screenshotPath: shot,
          lastError: `Erro de validação do LinkedIn: "${validationError}"`,
        });
        return 'needs_review';
      }

      // 2. Verifica se o modal ficou preso exatamente na mesma página após clicar em Avançar
      const stepSignatureAfter = await getModalStepSignature(modal);
      if (stepSignatureAfter && stepSignatureAfter === stepSignatureBefore) {
        sameStepCount++;
        if (sameStepCount >= 2) {
          const shot = await saveScreenshot(page, job.linkedin_job_id, 'needs-review-stuck-step');
          await closeModalSafely(modal, page);
          repo.markJobOutcome(job.id, 'needs_review', {
            screenshotPath: shot,
            lastError: `Modal não avançou após preenchimento da etapa (${stepSignatureAfter}).`,
          });
          return 'needs_review';
        }
      } else {
        sameStepCount = 0;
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

async function getModalStepSignature(modal: Locator, fields?: FormField[]): Promise<string> {
  const text = (await modal.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  const pageMatch = text.match(/\b(\d+\s+de\s+\d+\s+p[áa]ginas|\d+\s+of\s+\d+\s+pages|\d+%)\b/i);
  const labels = fields ? fields.map((f) => f.label).join('|') : '';
  return `${pageMatch?.[1] ?? text.slice(0, 120)}::${labels}`;
}

async function detectModalValidationError(modal: Locator): Promise<string | null> {
  // Nota: NÃO usar [role="alert"] genérico pois o toast verde "Upload do currículo concluído" usa role="alert"
  const classicErrorLoc = modal.locator('.artdeco-inline-feedback--error:visible').first();
  if (await classicErrorLoc.isVisible().catch(() => false)) {
    const errText = (await classicErrorLoc.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    if (errText) return errText;
  }

  const modalText = await modal.innerText().catch(() => '');
  const match = modalText.match(SDUI_VALIDATION_ERROR);
  return match ? match[0].trim() : null;
}

/**
 * Trata a etapa de currículo apenas quando o passo atual do modal é de currículo.
 * Retorna `true` quando um currículo já está selecionado ou foi enviado com sucesso.
 */
async function handleResumeIfNeeded(modal: Locator, page: Page, forceUpload = false): Promise<boolean> {
  const uploadBtn = modal
    .locator(
      'button:has-text("Carregar currículo"):visible, label:has-text("Carregar currículo"):visible, button:has-text("Upload resume"):visible, label:has-text("Upload resume"):visible, [aria-label*="Carregar currículo" i]:visible, [aria-label*="Upload resume" i]:visible'
    )
    .first();
  const hasUploadBtn = await uploadBtn.isVisible().catch(() => false);
  const modalFileInput = modal.locator('input[type="file"]').first();
  const hasModalFileInput = (await modalFileInput.count().catch(() => 0)) > 0;

  if (!hasUploadBtn && !hasModalFileInput && !forceUpload) {
    return false;
  }

  if (!forceUpload) {
    const alreadySelected = await modal
      .locator(
        '.jobs-document-upload-redesign-card__container--selected, input[type="radio"][name*="resume"]:checked, input[type="radio"]:checked, [aria-label*="Selected" i]:has-text(".pdf"), [aria-label*="Selecionado" i]:has-text(".pdf")'
      )
      .count()
      .catch(() => 0);
    if (alreadySelected > 0) return true;

    const existingPdfCard = modal
      .locator('label:has-text(".pdf"):visible, [role="radio"]:has-text(".pdf"):visible')
      .first();
    if (await existingPdfCard.isVisible().catch(() => false)) {
      await existingPdfCard.click().catch(() => undefined);
      await sleep(800);
      return true;
    }
  }

  if (!fs.existsSync(RESUME_PATH)) return false;

  if (hasUploadBtn) {
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 4_500 }).catch(() => null);
    await uploadBtn.click().catch(() => undefined);
    const fileChooser = await chooserPromise;
    if (fileChooser) {
      await fileChooser.setFiles(RESUME_PATH);
      console.log(`[applier] Currículo enviado via filechooser: ${path.basename(RESUME_PATH)}`);
      await sleep(randomInt(2500, 3800));
      return true;
    }
  }

  if (hasModalFileInput) {
    await modalFileInput.setInputFiles(RESUME_PATH);
    console.log(`[applier] Currículo enviado via input[file] do modal: ${path.basename(RESUME_PATH)}`);
    await sleep(randomInt(2200, 3500));
    return true;
  }

  return false;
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
      return;
    }
    const exactText = field.locator.getByText(value, { exact: true }).first();
    if (await exactText.isVisible().catch(() => false)) {
      await exactText.click();
      return;
    }
    if (field.options?.length) {
      const idx = field.options.findIndex((o) => o.toLowerCase() === value.toLowerCase());
      if (idx >= 0) {
        const radioInput = field.locator.locator('input[type="radio"]').nth(idx);
        await radioInput.click({ force: true });
        return;
      }
    }
    await field.locator.locator(`label:has-text("${escaped}"), span:has-text("${escaped}"), p:has-text("${escaped}")`).first().click();
    return;
  }
  if (field.fieldType === 'checkbox') {
    if (value === 'true' || /^(yes|sim)$/i.test(value)) {
      await field.locator
        .check({ force: true })
        .catch(async () => {
          const id = await field.locator.getAttribute('id').catch(() => null);
          if (id) {
            const lbl = page.locator(`label[for="${id}"]`).first();
            if (await lbl.isVisible().catch(() => false)) {
              await lbl.click();
              return;
            }
          }
          await field.locator.click({ force: true });
        });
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
        [
          'h2:has-text("Application sent")',
          'h2:has-text("Candidatura enviada")',
          'h3:has-text("Application sent")',
          'h3:has-text("Candidatura enviada")',
          '.artdeco-toast-item:has-text("sent")',
          '.artdeco-toast-item:has-text("enviada")',
          '.artdeco-modal__header:has-text("Candidatura enviada")',
          '.artdeco-modal__header:has-text("Application sent")',
          ':text-matches("Sua candidatura .* foi enviada", "i")',
          ':text-matches("Your application was sent", "i")',
          ':text-matches("Candidaturas enviadas.*Minhas vagas", "i")',
        ].join(', ')
      )
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });
    return true;
  } catch {
    const state = await detectJobPageState(page).catch(() => 'open');
    return state === 'already_applied';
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
      'button[data-test-modal-close-btn], button[data-dialog-dismiss], button[aria-label*="Dismiss" i], button[aria-label*="Fechar" i], button[aria-label*="Close" i], button:has(svg)'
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
