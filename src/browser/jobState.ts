import type { Page } from 'playwright';

export type JobPageState = 'open' | 'already_applied' | 'expired';

/**
 * Regiões da vaga onde o LinkedIn mostra o status da candidatura (cabeçalho e área do botão).
 * A descrição fica de fora de propósito: texto como "applied science" não pode virar "já aplicada".
 */
const STATUS_REGIONS = [
  '.job-details-jobs-unified-top-card__container--two-pane',
  '.job-details-jobs-unified-top-card__container',
  '.job-details-jobs-unified-top-card__primary-description-container',
  '.jobs-unified-top-card',
  '.jobs-details-top-card',
  '.jobs-s-apply',
  '.jobs-apply-button--top-card',
  '.artdeco-inline-feedback',
  '.post-apply-timeline',
].join(', ');

const EXPIRED_PATTERNS = [
  /no longer accepting applications/i,
  /n[ãa]o (aceita|est[áa]) mais (aceitando )?candidaturas/i,
];

const APPLIED_PATTERNS = [
  /\bapplied\s+(\d+|an?|one)\s+\w+\s+ago\b/i, // "Applied 3 days ago", "Applied an hour ago"
  /\bapplied\s+on\s+\w+/i, //                 "Applied on Nov 2"
  /\bapplication\s+(sent|submitted)\b/i,
  // Sem \b depois de "há": em regex JS sem a flag u, "á" não conta como letra e o \b falha.
  /candidatou-se\s+h[áa]\s/i, //              "Candidatou-se há 3 dias"
  /candidatura\s+enviada\s+h[áa]\s/i,
  /\bcandidatou-se\s+em\b/i,
];

/**
 * Interface nova (SDUI): lê o cabeçalho do painel de detalhes (na busca ou em /jobs/view/)
 * apenas até o título "Sobre a vaga"/"About the job", deixando a descrição de fora.
 */
async function semanticTopCardText(page: Page): Promise<string> {
  return page
    .evaluate(() => {
      const root =
        document.querySelector<HTMLElement>('[data-sdui-screen*="SemanticJobDetails"]') ??
        document.querySelector<HTMLElement>('[data-sdui-screen*="JobDetails"]') ??
        document.querySelector<HTMLElement>('main');
      if (!root) return '';
      const text = root.innerText;
      const cut = text.search(/\n\s*(Sobre a vaga|About the job)\s*\n/i);
      return cut > 0 ? text.slice(0, cut) : text.slice(0, 1200);
    })
    .catch(() => '');
}

export async function detectJobPageState(page: Page): Promise<JobPageState> {
  const texts = await page.locator(STATUS_REGIONS).allInnerTexts().catch(() => [] as string[]);
  const text = [...texts, await semanticTopCardText(page)].join('\n');

  if (EXPIRED_PATTERNS.some((p) => p.test(text))) return 'expired';
  if (APPLIED_PATTERNS.some((p) => p.test(text))) return 'already_applied';
  return 'open';
}
