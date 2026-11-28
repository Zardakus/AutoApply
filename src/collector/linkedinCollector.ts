import type { BrowserContext, Page } from 'playwright';
import { assertHealthySession } from '../browser/session.js';
import { gentleScroll, randomInt, sleep } from '../browser/humanize.js';
import { buildLinkedInSearchUrl, type SearchQueryConfig } from '../config/searchQueries.js';
import type { JobRepository } from '../db/jobRepository.js';

export interface CollectOptions {
  queries: SearchQueryConfig[];
  maxJobsPerRun: number;
  maxPagesPerQuery: number;
  runId: number;
}

export async function collectEasyApplyJobs(
  context: BrowserContext,
  repo: JobRepository,
  options: CollectOptions
): Promise<number> {
  const page = context.pages()[0] ?? (await context.newPage());
  let discoveredCount = 0;

  for (const query of options.queries) {
    if (discoveredCount >= options.maxJobsPerRun) break;

    for (let pageIdx = 0; pageIdx < options.maxPagesPerQuery; pageIdx++) {
      if (discoveredCount >= options.maxJobsPerRun) break;

      const searchUrl = buildLinkedInSearchUrl(query, pageIdx);
      console.log(`[collector] Buscando "${query.name}" (página ${pageIdx + 1})...`);
      await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
      await sleep(randomInt(2000, 4000));
      await assertHealthySession(page);

      const cards = page.locator('li[data-occludable-job-id], div[data-job-id]');
      const cardCount = await cards.count();
      if (cardCount === 0) break;

      for (let i = 0; i < cardCount; i++) {
        if (discoveredCount >= options.maxJobsPerRun) break;

        const card = cards.nth(i);
        const jobId =
          (await card.getAttribute('data-occludable-job-id')) ??
          (await card.getAttribute('data-job-id'));

        if (!jobId || repo.hasJob(jobId)) continue;

        await card.scrollIntoViewIfNeeded().catch(() => undefined);
        await card.click().catch(() => undefined);
        await sleep(randomInt(1200, 2500));

        const extracted = await extractJobDetails(page, jobId);
        if (!extracted) continue;

        const insertedId = repo.insertDiscoveredJob({
          ...extracted,
          runId: options.runId,
        });

        if (insertedId && extracted.status === 'discovered') {
          discoveredCount++;
          console.log(`[collector] + (${discoveredCount}/${options.maxJobsPerRun}) ${extracted.title} — ${extracted.company}`);
        }
      }

      await gentleScroll(page, 600);
    }
  }

  return discoveredCount;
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
  const title = (
    await page
      .locator('.job-details-jobs-unified-top-card__job-title, h1')
      .first()
      .innerText()
      .catch(() => '')
  ).trim();

  const company = (
    await page
      .locator('.job-details-jobs-unified-top-card__company-name, .jobs-unified-top-card__company-name')
      .first()
      .innerText()
      .catch(() => '')
  ).trim();

  const location = (
    await page
      .locator('.job-details-jobs-unified-top-card__primary-description-container')
      .first()
      .innerText()
      .catch(() => '')
  ).trim();

  const description = (
    await page
      .locator('#job-details, .jobs-description__content')
      .first()
      .innerText()
      .catch(() => '')
  ).trim();

  if (!title || !description) return null;

  const pageText = (await page.locator('.jobs-details__main-content').first().innerText().catch(() => '')).toLowerCase();
  let status: 'discovered' | 'already_applied' | 'expired' = 'discovered';
  if (pageText.includes('no longer accepting applications') || pageText.includes('não aceita mais candidaturas')) {
    status = 'expired';
  } else if (pageText.includes('candidatou-se') || pageText.includes('applied ')) {
    status = 'already_applied';
  }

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
