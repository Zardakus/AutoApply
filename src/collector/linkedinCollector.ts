import type { BrowserContext, Page } from 'playwright';
import { assertHealthySession } from '../browser/session.js';
import { detectJobPageState } from '../browser/jobState.js';
import { gentleScroll, randomInt, sleep } from '../browser/humanize.js';
import { buildLinkedInSearchUrl, type SearchQueryConfig } from '../config/searchQueries.js';
import type { ApplyType, AtsPlatform, JobRepository } from '../db/jobRepository.js';
import {
  classifyAtsPlatform,
  extractAtsUrlFromDescription,
  normalizeExternalApplyUrl,
} from './atsClassifier.js';

/** Interface nova de busca (/jobs/search-results/, SDUI): o ID da vaga vem no componentkey do card. */
const SEMANTIC_CARD_KEY_PREFIX = 'job-card-component-ref-';
/** Painel de detalhes da interface nova. */
export const SEMANTIC_DETAILS_SELECTOR = '[data-sdui-screen*="SemanticJobDetails"]';

const CARD_SELECTOR = [
  // Interface clássica (/jobs/search/)
  'li[data-occludable-job-id]',
  'div.job-card-container[data-job-id]',
  'div[data-job-id]',
  // Interface nova: o mesmo componentkey se repete num div interno, por isso o filtro por role
  `[role="button"][componentkey^="${SEMANTIC_CARD_KEY_PREFIX}"]`,
].join(', ');

export interface CollectOptions {
  queries: SearchQueryConfig[];
  maxJobsPerRun: number;
  maxPagesPerQuery: number;
  runId: number;
  /** 'easy_apply' (padrão) coleta apenas Easy Apply; 'external' coleta apenas vagas com candidatura externa. */
  collectMode?: ApplyType;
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

      const cards = page.locator(CARD_SELECTOR);
      const cardCount = await cards.count();
      if (cardCount === 0) {
        console.log(`[collector] Nenhum card de vaga encontrado na página ${pageIdx + 1}.`);
        break;
      }

      const seenOnPage = new Set<string>();

      for (let i = 0; i < cardCount; i++) {
        if (discoveredCount >= options.maxJobsPerRun || shouldStop()) break;

        const card = cards.nth(i);
        const componentKey = await card.getAttribute('componentkey', { timeout: 3_000 }).catch(() => null);
        const isSemanticCard = componentKey?.startsWith(SEMANTIC_CARD_KEY_PREFIX) ?? false;
        const rawJobId =
          (await card.getAttribute('data-occludable-job-id', { timeout: 3_000 }).catch(() => null)) ??
          (await card.getAttribute('data-job-id', { timeout: 3_000 }).catch(() => null)) ??
          (isSemanticCard ? componentKey!.slice(SEMANTIC_CARD_KEY_PREFIX.length) : null);
        const jobId = rawJobId?.trim();

        if (!jobId || !/^\d+$/.test(jobId) || seenOnPage.has(jobId) || repo.hasJob(jobId)) continue;
        seenOnPage.add(jobId);

        await card.scrollIntoViewIfNeeded().catch(() => undefined);
        const clickableTitle = card.locator('a.job-card-container__link, a.job-card-list__title--link, a').first();
        if (isSemanticCard) {
          // Interface nova: o card inteiro é o botão (role="button"); não há link de título.
          await card.click().catch(() => undefined);
        } else if (await clickableTitle.isVisible().catch(() => false)) {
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

        const targetMode = options.collectMode ?? 'easy_apply';
        if (targetMode === 'external' && extracted.applyType !== 'external') {
          continue;
        }
        if (targetMode === 'easy_apply' && extracted.applyType === 'external') {
          continue;
        }

        const insertedId = repo.insertDiscoveredJob({
          ...extracted,
          runId: options.runId,
        });

        if (insertedId && extracted.status === 'discovered') {
          discoveredCount++;
          const tag =
            extracted.applyType === 'external'
              ? ` [externa:${extracted.atsPlatform ?? 'other'}]`
              : '';
          console.log(
            `[collector] + (${discoveredCount}/${options.maxJobsPerRun})${tag} ${extracted.title} — ${extracted.company}`
          );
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
      ({ id, semanticDetails }) => {
        const titleLink = document.querySelector(
          [
            '.job-details-jobs-unified-top-card__job-title a',
            '.jobs-unified-top-card__job-title a',
            '.jobs-details__main-content a[href*="/jobs/view/"]',
            `${semanticDetails} a[href*="/jobs/view/"]`,
          ].join(', ')
        );
        const href = titleLink?.getAttribute('href');
        if (href) return href.includes(`/jobs/view/${id}`);
        return new URL(window.location.href).searchParams.get('currentJobId') === id;
      },
      { id: jobId, semanticDetails: SEMANTIC_DETAILS_SELECTOR },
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
  applyType: ApplyType;
  externalApplyUrl: string | null;
  atsPlatform: AtsPlatform | null;
} | null> {
  await page
    .locator(
      `#job-details, .jobs-description__content, .jobs-box__html-content, ${SEMANTIC_DETAILS_SELECTOR} [data-testid="expandable-text-box"]`
    )
    .first()
    .waitFor({ state: 'visible', timeout: 5000 })
    .catch(() => undefined);

  const semantic = await extractSemanticJobDetails(page, linkedinJobId);
  const fields = semantic ?? (await extractClassicJobDetails(page));
  if (!fields.title || !fields.description) return null;

  const pageState = await detectJobPageState(page);
  const status: 'discovered' | 'already_applied' | 'expired' =
    pageState === 'open' ? 'discovered' : pageState;

  const channel = await detectApplyChannel(page, fields.description);

  return {
    linkedinJobId,
    title: fields.title,
    company: fields.company || 'Empresa não identificada',
    location: fields.location || null,
    url: `https://www.linkedin.com/jobs/view/${linkedinJobId}/`,
    description: fields.description,
    status,
    applyType: channel.applyType,
    externalApplyUrl: channel.externalApplyUrl,
    atsPlatform: channel.atsPlatform,
  };
}

/**
 * Identifica no painel da vaga se o botão é Easy Apply ou Candidatura Externa,
 * tentando extrair o link externo real e classificar o ATS (Greenhouse, Lever, Gupy, etc.).
 */
async function detectApplyChannel(
  page: Page,
  description: string
): Promise<{
  applyType: ApplyType;
  externalApplyUrl: string | null;
  atsPlatform: AtsPlatform | null;
}> {
  const easyApplyCount = await page
    .locator(
      'button[aria-label*="Easy Apply" i]:visible, button[aria-label*="candidatura simplificada" i]:visible, button:has-text("Candidatura simplificada"):visible, button:has-text("Easy Apply"):visible'
    )
    .count()
    .catch(() => 0);

  if (easyApplyCount > 0) {
    return { applyType: 'easy_apply', externalApplyUrl: null, atsPlatform: null };
  }

  const externalHref = await page
    .evaluate((detailsSelector) => {
      const root =
        document.querySelector(detailsSelector) ??
        document.querySelector('.jobs-unified-top-card') ??
        document.querySelector('main') ??
        document.body;
      const anchors = Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]'));
      for (const a of anchors) {
        const label = `${a.getAttribute('aria-label') ?? ''} ${a.innerText ?? ''}`.toLowerCase();
        const href = a.getAttribute('href') ?? '';
        const isApplyLink =
          label.includes('candidatar') ||
          label.includes('apply') ||
          href.includes('offsiteApply') ||
          href.includes('externalApply') ||
          /greenhouse\.io|lever\.co|gupy\.io|ashbyhq\.com|myworkdayjobs\.com|smartrecruiters\.com/i.test(
            href
          );
        if (isApplyLink && !label.includes('simplificada') && !label.includes('easy apply')) {
          return a.href || href;
        }
      }
      return null;
    }, SEMANTIC_DETAILS_SELECTOR)
    .catch(() => null);

  const normalizedHref = normalizeExternalApplyUrl(externalHref);
  const descAtsUrl = extractAtsUrlFromDescription(description);
  const externalApplyUrl = normalizedHref ?? descAtsUrl;
  const atsPlatform = classifyAtsPlatform(externalApplyUrl, description);

  return {
    applyType: 'external',
    externalApplyUrl,
    atsPlatform,
  };
}

interface DetailFields {
  title: string;
  company: string;
  location: string;
  description: string;
}

/**
 * Interface nova (SDUI): as classes CSS são geradas e mudam a cada versão, então a leitura
 * usa só estrutura e atributos estáveis (link /jobs/view/, link /company/, data-testid).
 * Devolve null se o painel novo não estiver na página.
 */
async function extractSemanticJobDetails(page: Page, jobId: string): Promise<DetailFields | null> {
  return page
    .evaluate(
      ({ id, detailsSelector }) => {
        const root = document.querySelector(detailsSelector);
        if (!root) return null;

        const titleLink =
          root.querySelector<HTMLAnchorElement>(`a[href*="/jobs/view/${id}"]`) ??
          root.querySelector<HTMLAnchorElement>('a[href*="/jobs/view/"]');
        const title = titleLink?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

        const companyLink = root.querySelector<HTMLAnchorElement>('a[href*="/company/"]');
        const company = companyLink?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

        // Linha logo abaixo do título: "Brasil · há 3 dias · Mais de 100 candidaturas"
        let location = '';
        let node: Element | null = titleLink?.closest('[data-display-contents]') ?? titleLink?.parentElement ?? null;
        while (node && !location) {
          node = node.nextElementSibling;
          if (node?.tagName === 'P') {
            location = (node.textContent ?? '').split('·')[0]?.replace(/\s+/g, ' ').trim() ?? '';
          }
        }

        // A primeira caixa expansível do painel é "Sobre a vaga" (a segunda é "Sobre a empresa").
        const descriptionBox = root.querySelector<HTMLElement>('[data-testid="expandable-text-box"]');
        const description = descriptionBox?.innerText.trim() ?? '';

        return { title, company, location, description };
      },
      { id: jobId, detailsSelector: SEMANTIC_DETAILS_SELECTOR }
    )
    .catch(() => null);
}

/** Interface clássica (/jobs/search/). */
async function extractClassicJobDetails(page: Page): Promise<DetailFields> {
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

  return { title, company, location, description };
}
