import type { Locator, Page } from 'playwright';
import { onShutdown } from '../runtime/shutdown.js';

export function randomInt(minMs: number, maxMs: number): number {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Como `sleep`, mas acorda na hora se o encerramento for pedido (Ctrl+C). */
export function interruptibleSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    void onShutdown().then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function pauseBetweenFields(): Promise<void> {
  await sleep(randomInt(1500, 4500));
}

export async function pauseBetweenJobs(): Promise<void> {
  await interruptibleSleep(randomInt(15000, 45000));
}

export async function humanType(locator: Locator, text: string): Promise<void> {
  await locator.click();
  if (text.length > 80) {
    await locator.fill(text);
    return;
  }
  await locator.fill('');
  await locator.pressSequentially(text, { delay: randomInt(45, 110) });
}

export async function gentleScroll(page: Page, deltaY = 450): Promise<void> {
  await page.mouse.wheel(0, deltaY);
  await sleep(randomInt(600, 1200));
}
