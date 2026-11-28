import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';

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

export async function isAuthenticatedSession(page: Page): Promise<boolean> {
  const cookies = await page.context().cookies('https://www.linkedin.com').catch(() => []);
  if (cookies.some((c) => c.name === 'li_at' && c.value)) {
    return true;
  }
  const url = page.url();
  if (url.includes('/feed')) {
    return true;
  }
  const hasGlobalNav = await page.locator('#global-nav, .global-nav__me, nav.global-nav').count().catch(() => 0);
  return hasGlobalNav > 0;
}

export async function assertHealthySession(page: Page): Promise<void> {
  const url = page.url();
  if (
    url.includes('/checkpoint/') ||
    url.includes('/challenge/') ||
    url.includes('/login') ||
    url.includes('/uas/login') ||
    url.includes('/authwall')
  ) {
    throw new SecurityAbortError(
      'aborted_captcha',
      `Sessão redirecionada para autenticação/desafio: ${url}. Rode "npm run login" novamente.`
    );
  }

  const authenticated = await isAuthenticatedSession(page);
  if (!authenticated) {
    throw new SecurityAbortError(
      'aborted_captcha',
      `Sessão não autenticada no LinkedIn (${url}). Rode "npm run login" antes de iniciar.`
    );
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
