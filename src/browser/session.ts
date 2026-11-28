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

export function acquireProfileLock(): void {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  if (fs.existsSync(LOCK_FILE)) {
    const pid = fs.readFileSync(LOCK_FILE, 'utf-8').trim();
    throw new Error(
      `Já existe uma execução ativa (PID ${pid}) usando o perfil. Se foi encerrada abruptamente, remova ${LOCK_FILE}.`
    );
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
  });
}

export async function assertHealthySession(page: Page): Promise<void> {
  const url = page.url();
  if (url.includes('/checkpoint/') || url.includes('/challenge/') || url.includes('/login')) {
    throw new SecurityAbortError(
      'aborted_captcha',
      `Sessão redirecionada para autenticação/desafio: ${url}. Rode "npm run login" novamente.`
    );
  }

  const bodyText = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
  if (
    bodyText.includes('too many requests') ||
    bodyText.includes('you have reached the daily') ||
    bodyText.includes('limite diário')
  ) {
    throw new SecurityAbortError(
      'aborted_rate_limit',
      'LinkedIn sinalizou limite temporário / HTTP 429.'
    );
  }
}
