import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright';

/**
 * Detecta a presença de desafios CAPTCHA / verificação humana visíveis ou bloqueantes
 * (reCAPTCHA, hCaptcha, Cloudflare Turnstile).
 * Política de segurança: NUNCA tentar resolver ou burlar CAPTCHAs — interrompe e registra needs_review.
 */
export async function detectCaptchaOnPage(page: Page): Promise<string | null> {
  const challengeText = await page
    .evaluate(() => {
      const bodyText = (document.body?.innerText ?? '').toLowerCase();
      if (
        bodyText.includes('verify you are human') ||
        bodyText.includes('verifique se você é humano') ||
        bodyText.includes('confirme que você é humano') ||
        bodyText.includes('confirme que é humano') ||
        bodyText.includes('checking your browser') ||
        bodyText.includes('just a moment...') ||
        bodyText.includes('attention required! | cloudflare')
      ) {
        return 'Cloudflare / verificação humana bloqueando a página';
      }

      const captchaSelectors = [
        '[data-captcha-widget="turnstile"]',
        '[data-sentry-component="TurnstileChallenge"]',
        'iframe[src*="challenges.cloudflare.com"]',
        'iframe[src*="hcaptcha.com"]',
        'iframe[src*="recaptcha/api2/bframe"]',
        'iframe[src*="recaptcha/enterprise/bframe"]',
        'iframe[src*="recaptcha/api2/anchor"]:not([src*="size=invisible"])',
        'iframe[src*="recaptcha/enterprise/anchor"]:not([src*="size=invisible"])',
        '.h-captcha:not([style*="display: none"])',
        '.cf-turnstile:not([style*="display: none"])',
      ];
      for (const sel of captchaSelectors) {
        const els = Array.from(document.querySelectorAll<HTMLElement>(sel));
        for (const el of els) {
          // Ignora badge passivo invisível do reCAPTCHA v3 no canto da tela
          if (el.closest('.grecaptcha-badge')) continue;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
            continue;
          }
          const rect = el.getBoundingClientRect();
          if (rect.width > 90 && rect.height > 40) {
            return `Widget CAPTCHA detectado (${sel})`;
          }
        }
      }
      return null;
    })
    .catch(() => null);

  return challengeText;
}

export async function saveExternalScreenshot(
  page: Page,
  jobId: string,
  tag: string
): Promise<string> {
  const dir = path.resolve(process.cwd(), 'logs', 'screenshots');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${Date.now()}-ext-${jobId}-${tag}.png`);
  await page.screenshot({ path: filePath, fullPage: false }).catch(() => undefined);
  return filePath;
}

/**
 * Limpa rótulos extraídos de formulários externos (remove asterisco final, espaços múltiplos).
 */
export function cleanExternalLabel(raw: string): string {
  return raw
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*\(optional\)\s*$/i, '')
    .replace(/\s*\(opcional\)\s*$/i, '')
    .trim();
}

export async function isElementVisible(loc: Locator): Promise<boolean> {
  return loc.isVisible().catch(() => false);
}
