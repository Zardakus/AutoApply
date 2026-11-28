import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { getEnv } from '../config/env.js';
import { sleep } from './humanize.js';

export const PROFILE_DIR = path.resolve(process.cwd(), 'profiles', 'linkedin-chromium');
const LOCK_FILE = path.resolve(process.cwd(), 'profiles', '.lock');

export class SecurityAbortError extends Error {
  constructor(
    public readonly reason: 'aborted_captcha' | 'aborted_rate_limit',
    message: string
  ) {
    super(message);
    this.name = 'SecurityAbortError';
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

export function acquireProfileLock(): void {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  if (fs.existsSync(LOCK_FILE)) {
    const rawPid = fs.readFileSync(LOCK_FILE, 'utf-8').trim();
    const pid = Number(rawPid);
    if (isProcessAlive(pid)) {
      throw new Error(
        `Já existe uma execução ativa (PID ${rawPid}) usando o perfil. Aguarde o término ou encerre o processo.`
      );
    }
    console.warn(`[session] Lock órfão detectado (PID ${rawPid} inativo). Removendo ${LOCK_FILE}...`);
    fs.rmSync(LOCK_FILE, { force: true });
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid), 'utf-8');
}

export function releaseProfileLock(): void {
  if (fs.existsSync(LOCK_FILE)) {
    fs.rmSync(LOCK_FILE, { force: true });
  }
}

export async function openPersistentContext(headless = false): Promise<BrowserContext> {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  return chromium.launchPersistentContext(PROFILE_DIR, {
    channel: 'chrome',
    headless,
    viewport: { width: 1366, height: 860 },
    args: ['--disable-blink-features=AutomationControlled'],
    // O encerramento é do nosso código (index.ts): o Playwright não deve matar o
    // navegador no Ctrl+C, senão a vaga em andamento vira "failed" sem motivo.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
}

export function isUnauthenticatedUrl(url: string): boolean {
  return (
    url.includes('/login') ||
    url.includes('/uas/login') ||
    url.includes('/authwall') ||
    url.includes('/checkpoint/') ||
    url.includes('/challenge/')
  );
}

export async function isAuthenticatedSession(page: Page): Promise<boolean> {
  const url = page.url();
  if (!url || url === 'about:blank' || isUnauthenticatedUrl(url)) {
    return false;
  }

  // Se houver formulário de login ou botão "Entrar" da página pública, não está autenticado
  const guestIndicators = await page
    .locator(
      'input#username:visible, input[name="session_key"]:visible, form.sign-in-form:visible, a.nav__button-secondary[href*="/login"]:visible, a.sign-in-form__sign-in-cta:visible'
    )
    .count()
    .catch(() => 0);
  if (guestIndicators > 0) {
    return false;
  }

  const cookies = await page.context().cookies('https://www.linkedin.com').catch(() => []);
  const hasLiAt = cookies.some((c) => c.name === 'li_at' && c.value && c.value.length > 10);
  if (hasLiAt) {
    return true;
  }

  const hasGlobalNav = await page
    .locator('#global-nav, .global-nav__me, nav.global-nav')
    .count()
    .catch(() => 0);
  return hasGlobalNav > 0;
}

export async function waitForInteractiveLogin(page: Page, timeoutMs = 180_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isAuthenticatedSession(page)) {
      await sleep(2000);
      return true;
    }
    await sleep(1500);
  }
  return false;
}

export async function assertHealthySession(page: Page): Promise<void> {
  const currentUrl = page.url();

  if (currentUrl.includes('/checkpoint/') || currentUrl.includes('/challenge/')) {
    throw new SecurityAbortError(
      'aborted_captcha',
      `Sessão redirecionada para desafio/verificação: ${currentUrl}. Rode "npm run login" novamente.`
    );
  }

  const needsLogin =
    currentUrl.includes('/login') ||
    currentUrl.includes('/uas/login') ||
    currentUrl.includes('/authwall') ||
    !(await isAuthenticatedSession(page));

  if (needsLogin) {
    const headless = getEnv().HEADLESS;
    if (headless) {
      throw new SecurityAbortError(
        'aborted_captcha',
        `Sessão não autenticada no LinkedIn (${currentUrl}). Rode "npm run login" antes de iniciar.`
      );
    }

    // Extrai a URL original caso o LinkedIn tenha redirecionado para /authwall?sessionRedirect=...
    let returnUrl = currentUrl;
    try {
      const parsed = new URL(currentUrl);
      const redirectParam = parsed.searchParams.get('sessionRedirect');
      if (redirectParam && redirectParam.startsWith('https://www.linkedin.com/')) {
        returnUrl = redirectParam;
      }
    } catch {
      // mantém currentUrl
    }

    console.warn(
      '\n[session] Sessão do LinkedIn expirada ou desconectada. Redirecionando para a tela de login...'
    );
    console.warn(
      '[session] Faça login manualmente na janela do Chrome aberta — a execução continuará sozinha assim que o login terminar (timeout: 3 min).\n'
    );

    if (!currentUrl.includes('/login')) {
      await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded' });
    }

    const loggedIn = await waitForInteractiveLogin(page, 180_000);
    if (!loggedIn) {
      throw new SecurityAbortError(
        'aborted_captcha',
        'Tempo esgotado aguardando login manual no LinkedIn.'
      );
    }

    console.log('[session] Login concluído e sessão salva! Retomando navegação...');
    if (returnUrl && !isUnauthenticatedUrl(returnUrl)) {
      await page.goto(returnUrl, { waitUntil: 'domcontentloaded' });
      await sleep(2500);
    }
  }

  const bodyText = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
  if (
    bodyText.includes('precisamos apenas confirmar seu e-mail') ||
    bodyText.includes('solicite um novo link de confirmação') ||
    bodyText.includes('please confirm your email')
  ) {
    console.warn(
      '[session] AVISO: O LinkedIn exibe alerta de confirmação de e-mail pendente na conta. O carregamento do Easy Apply pode ser bloqueado até que o e-mail seja confirmado.'
    );
  }
  if (
    bodyText.includes('too many requests') ||
    bodyText.includes('http error 429') ||
    bodyText.includes('you have reached the daily') ||
    bodyText.includes('limite diário de candidaturas')
  ) {
    throw new SecurityAbortError(
      'aborted_rate_limit',
      'LinkedIn sinalizou limite temporário / HTTP 429.'
    );
  }
}
