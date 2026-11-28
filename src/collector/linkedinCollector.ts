import type { BrowserContext, Page } from 'playwright';
import { assertHealthySession } from '../browser/session.js';
import { detectJobPageState } from '../browser/jobState.js';
import { gentleScroll, randomInt, sleep } from '../browser/humanize.js';
import { buildLinkedInSearchUrl, type SearchQueryConfig } from '../config/searchQueries.js';
import type { JobRepository } from '../db/jobRepository.js';

export interface CollectOptions {
  queries: SearchQueryConfig[];
  maxJobsPerRun: number;
  maxPagesPerQuery: number;
  runId: number;
  /** Interrompe a coleta entre cards/páginas (ex.: Ctrl+C). */
  shouldStop?: () => boolean;
}

export async function collectEasyApplyJobs(
  context: BrowserContext,
  repo: JobRepository,
  options: CollectOptions
): Promise<number> {
  const page = context.pages()[0] ?? (await context.newPage());
  let discoveredCount = 0;
  const shouldStop = options.shouldStop ?? (() => false);

  for (const query of options.queries) {
    if (discoveredCount >= options.maxJobsPerRun || shouldStop()) break;

    for (let pageIdx = 0; pageIdx < options.maxPagesPerQuery; pageIdx++) {
      if (discoveredCount >= options.maxJobsPerRun || shouldStop()) break;

      const searchUrl = buildLinkedInSearchUrl(query, pageIdx);
      console.log(`[collector] Buscando "${query.name}" (página ${pageIdx + 1})...`);
      await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
      await sleep(randomInt(2500, 4000));
      await assertHealthySession(page);

      const noResults = await page
        .locator('.jobs-search-no-results-banner, h1:has-text("No matching jobs found"), h1:has-text("Nenhuma vaga encontrada")')
        .count()
        .catch(() => 0);
      if (noResults > 0) {
        console.log(`[collector] Nenhum resultado na página ${pageIdx + 1} para "${query.name}".`);
        break;
      }

      // Rola a lista lateral para forçar a renderização dos cards com lazy-load do LinkedIn
      const listContainer = page
        .locator('.jobs-search-results-list, .scaffold-layout__list > div')
        .first();
      if (await listContainer.isVisible().catch(() => false)) {
        for (let s = 0; s < 3; s++) {
          await listContainer.evaluate((el) => el.scrollBy(0, 600)).catch(() => undefined);
          await sleep(randomInt(400, 700));
        }
        await listContainer.evaluate((el) => el.scrollTo(0, 0)).catch(() => undefined);
        await sleep(500);
      }

      const cards = page.locator('li[data-occludable-job-id], div.job-card-container[data-job-id], div[data-job-id]');
      const cardCount = await cards.count();
      if (cardCount === 0) {
        console.log(`[collector] Nenhum card de vaga encontrado na página ${pageIdx + 1}.`);
        break;
      }

      const seenOnPage = new Set<string>();

      for (let i = 0; i < cardCount; i++) {
        if (discoveredCount >= options.maxJobsPerRun || shouldStop()) break;

        const card = cards.nth(i);
        const rawJobId =
          (await card.getAttribute('data-occludable-job-id')) ??
          (await card.getAttribute('data-job-id'));
        const jobId = rawJobId?.trim();

        if (!jobId || seenOnPage.has(jobId) || repo.hasJob(jobId)) continue;
        seenOnPage.add(jobId);

        await card.scrollIntoViewIfNeeded().catch(() => undefined);
        const clickableTitle = card.locator('a.job-card-container__link, a.job-card-list__title--link, a').first();
        if (await clickableTitle.isVisible().catch(() => false)) {
          await clickableTitle.click().catch(() => card.click().catch(() => undefined));
        } else {
          await card.click().catch(() => undefined);
        }

        if (!(await waitForSelectedJob(page, jobId))) {
          console.warn(`[collector] Painel de detalhes não trocou para a vaga ${jobId}; pulando para não gravar dados da vaga anterior.`);
          continue;
        }
        await sleep(randomInt(900, 1800));

        const extracted = await extractJobDetails(page, jobId);
        if (!extracted) continue;

        const insertedId = repo.insertDiscoveredJob({
          ...extracted,
          runId: options.runId,
        });

        if (insertedId && extracted.status === 'discovered') {
          discoveredCount++;
          console.log(`[collector] + (${discoveredCount}/${options.maxJobsPerRun}) ${extracted.title} — ${extracted.company}`);
        } else if (insertedId) {
          console.log(`[collector] ~ (${extracted.status}) ${extracted.title} — ${extracted.company}`);
        }
      }

      await gentleScroll(page, 600);
    }
  }

  return discoveredCount;
}

/**
 * Espera o painel da direita exibir a vaga clicada. Sem isso, um painel lento faz o
 * título/descrição da vaga anterior serem gravados com o ID da vaga nova.
 * Preferência: link do título no topo do painel; na falta dele, o `currentJobId` da URL.
 */
async function waitForSelectedJob(page: Page, jobId: string): Promise<boolean> {
  try {
    await page.waitForFunction(
      (id) => {
        const titleLink = document.querySelector(
          '.job-details-jobs-unified-top-card__job-title a, .jobs-unified-top-card__job-title a, .jobs-details__main-content a[href*="/jobs/view/"]'
        );
        const href = titleLink?.getAttribute('href');
        if (href) return href.includes(`/jobs/view/${id}`);
        return new URL(window.location.href).searchParams.get('currentJobId') === id;
      },
      jobId,
      { timeout: 8_000 }
    );
    return true;
  } catch {
    return false;
  }
}

async function extractJobDetails(
  page: Page,
  linkedinJobId: string
): Promise<{
  linkedinJobId: string;
  title: string;
  company: string;
  location: string | null;
  url: string;
  description: string;
  status: 'discovered' | 'already_applied' | 'expired';
} | null> {
  await page
    .locator('#job-details, .jobs-description__content, .jobs-box__html-content')
    .first()
    .waitFor({ state: 'visible', timeout: 5000 })
    .catch(() => undefined);

  const rawTitle = (
    await page
      .locator(
        '.job-details-jobs-unified-top-card__job-title, .jobs-unified-top-card__job-title, .t-24.job-details-jobs-unified-top-card__job-title, h1'
      )
      .first()
      .innerText()
      .catch(() => '')
  ).trim();
  const title = rawTitle.split('\n')[0]?.trim() ?? '';

  const company = (
    await page
      .locator(
        '.job-details-jobs-unified-top-card__company-name, .jobs-unified-top-card__company-name, .job-details-jobs-unified-top-card__primary-description-container a'
      )
      .first()
      .innerText()
      .catch(() => '')
  ).trim();

  const location = (
    await page
      .locator(
        '.job-details-jobs-unified-top-card__primary-description-container, .jobs-unified-top-card__primary-description, .job-details-jobs-unified-top-card__tertiary-description-container'
      )
      .first()
      .innerText()
      .catch(() => '')
  ).trim();

  const description = (
    await page
      .locator('#job-details, .jobs-description__content, .jobs-box__html-content')
      .first()
      .innerText()
      .catch(() => '')
  ).trim();

  if (!title || !description) return null;

  const pageState = await detectJobPageState(page);
  const status: 'discovered' | 'already_applied' | 'expired' =
    pageState === 'open' ? 'discovered' : pageState;

  return {
    linkedinJobId,
    title,
    company: company || 'Empresa não identificada',
    location: location || null,
    url: `https://www.linkedin.com/jobs/view/${linkedinJobId}/`,
    description,
    status,
  };
}
