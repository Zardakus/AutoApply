import type { BrowserContext, Page } from 'playwright';
import { randomInt, sleep } from '../browser/humanize.js';
import { detectJobPageState } from '../browser/jobState.js';
import { assertHealthySession } from '../browser/session.js';
import { classifyAtsPlatform, normalizeExternalApplyUrl } from '../collector/atsClassifier.js';
import type { AtsPlatform, JobRecord, JobRepository } from '../db/jobRepository.js';

export interface ResolvedExternalDestination {
  status: 'resolved' | 'expired' | 'already_applied' | 'not_found';
  externalUrl: string | null;
  atsPlatform: AtsPlatform;
  /** Página já aberta no portal externo (se abriu nova aba ao clicar em "Candidatar-se"). */
  externalPage?: Page;
}

/**
 * Descobre a URL externa real e a plataforma ATS (Greenhouse, Lever, Gupy, Workday, etc.)
 * de uma vaga externa do LinkedIn, persistindo o resultado no banco para enriquecer o Dashboard.
 */
export async function resolveExternalApplyDestination(
  context: BrowserContext,
  linkedinPage: Page,
  repo: JobRepository,
  job: JobRecord
): Promise<ResolvedExternalDestination> {
  // 1. Se já temos a URL externa real salva no banco, reaproveita direto sem abrir o LinkedIn
  const existingUrl = normalizeExternalApplyUrl(job.external_apply_url);
  if (existingUrl) {
    const ats = classifyAtsPlatform(existingUrl, job.description);
    if (ats !== job.ats_platform) {
      repo.updateExternalDestination(job.id, existingUrl, ats);
    }
    return {
      status: 'resolved',
      externalUrl: existingUrl,
      atsPlatform: ats,
    };
  }

  // 2. Abre a página da vaga no LinkedIn para inspecionar/clicar no botão externo "Candidatar-se"
  await linkedinPage.goto(job.url, { waitUntil: 'domcontentloaded' });
  await sleep(randomInt(2000, 3200));
  await assertHealthySession(linkedinPage);

  const pageState = await detectJobPageState(linkedinPage);
  if (pageState === 'expired' || pageState === 'already_applied') {
    repo.markJobOutcome(job.id, pageState);
    return {
      status: pageState,
      externalUrl: null,
      atsPlatform: job.ats_platform ?? 'other',
    };
  }

  // 3. Tenta localizar um <a> ou <button> de candidatura externa (que NÃO seja Easy Apply)
  const applyTrigger = linkedinPage
    .locator(
      [
        'a[aria-label*="Candidatar-se" i]:not([aria-label*="simplificada" i]):visible',
        'a[aria-label*="Apply" i]:not([aria-label*="Easy Apply" i]):visible',
        'button[aria-label*="Candidatar-se" i]:not([aria-label*="simplificada" i]):visible',
        'button[aria-label*="Apply" i]:not([aria-label*="Easy Apply" i]):visible',
        'a:text-is("Candidatar-se"):visible',
        'button:text-is("Candidatar-se"):visible',
        'a:text-is("Apply"):visible',
        'button:text-is("Apply"):visible',
      ].join(', ')
    )
    .first();

  if (!(await applyTrigger.isVisible().catch(() => false))) {
    return {
      status: 'not_found',
      externalUrl: null,
      atsPlatform: job.ats_platform ?? 'other',
    };
  }

  // 3a. Checa se o próprio elemento já possui href externo direto
  const rawHref = await applyTrigger.getAttribute('href').catch(() => null);
  const directUrl = normalizeExternalApplyUrl(rawHref);
  if (directUrl) {
    const ats = classifyAtsPlatform(directUrl, job.description);
    repo.updateExternalDestination(job.id, directUrl, ats);
    return {
      status: 'resolved',
      externalUrl: directUrl,
      atsPlatform: ats,
    };
  }

  // 3b. Clica no botão externo e captura a nova aba aberta (o LinkedIn redireciona via JS)
  const newPagePromise = context.waitForEvent('page', { timeout: 10_000 }).catch(() => null);
  await applyTrigger.click().catch(() => undefined);
  const popup = await newPagePromise;

  if (!popup) {
    // Alguns fluxos do LinkedIn abrem um modal intermediário ("Continuar para o site da empresa")
    const continueBtn = linkedinPage
      .locator(
        'a:has-text("Continuar"):visible, button:has-text("Continuar"):visible, a:has-text("Continue"):visible, button:has-text("Continue"):visible'
      )
      .first();
    if (await continueBtn.isVisible().catch(() => false)) {
      const popup2Promise = context.waitForEvent('page', { timeout: 10_000 }).catch(() => null);
      await continueBtn.click().catch(() => undefined);
      const popup2 = await popup2Promise;
      if (popup2) {
        return finalizePopupDestination(popup2, repo, job);
      }
    }

    return {
      status: 'not_found',
      externalUrl: null,
      atsPlatform: job.ats_platform ?? 'other',
    };
  }

  return finalizePopupDestination(popup, repo, job);
}

async function finalizePopupDestination(
  popup: Page,
  repo: JobRepository,
  job: JobRecord
): Promise<ResolvedExternalDestination> {
  await popup.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => undefined);
  // Aguarda eventual redirect intermediário de tracking (linkedin.com/redir -> ats)
  for (let i = 0; i < 6; i++) {
    const current = popup.url();
    if (current && current !== 'about:blank' && !current.includes('linkedin.com')) {
      break;
    }
    await sleep(1000);
  }

  const finalUrl = normalizeExternalApplyUrl(popup.url()) ?? (popup.url().startsWith('http') ? popup.url() : null);
  const ats = classifyAtsPlatform(finalUrl, job.description);
  repo.updateExternalDestination(job.id, finalUrl, ats);

  return {
    status: 'resolved',
    externalUrl: finalUrl,
    atsPlatform: ats,
    externalPage: popup,
  };
}
