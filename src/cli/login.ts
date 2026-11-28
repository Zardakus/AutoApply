import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  acquireProfileLock,
  isAuthenticatedSession,
  openPersistentContext,
  releaseProfileLock,
} from '../browser/session.js';
import { sleep } from '../browser/humanize.js';

async function waitForActiveSessionOrEnter(page: import('playwright').Page): Promise<void> {
  let stopped = false;

  const pollAuth = (async () => {
    while (!stopped) {
      const url = page.url();
      const onLoginOrChallenge =
        url.includes('/login') ||
        url.includes('/uas/login') ||
        url.includes('/checkpoint/') ||
        url.includes('/challenge/');
      if (!onLoginOrChallenge && (await isAuthenticatedSession(page))) {
        console.log(`\n[login] Sessão autenticada detectada automaticamente (${url}).`);
        await sleep(2000);
        return;
      }
      await sleep(1500);
    }
  })();

  if (!input.isTTY) {
    await pollAuth;
    return;
  }

  const rl = readline.createInterface({ input, output });
  try {
    await Promise.race([
      pollAuth,
      rl.question('Quando o feed carregar normalmente, pressione ENTER aqui (ou aguarde a detecção automática)... '),
    ]);
  } finally {
    stopped = true;
    rl.close();
  }
}

async function main(): Promise<void> {
  acquireProfileLock();
  const context = await openPersistentContext(false);
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded' });
    await sleep(1500);

    if (await isAuthenticatedSession(page)) {
      console.log('[login] Sessão do LinkedIn já está autenticada e ativa em profiles/linkedin-chromium/.');
      await sleep(1500);
      return;
    }

    await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded' });
    console.log('\n[login] Faça login manualmente no LinkedIn na janela do Chrome aberta (incluindo 2FA, se solicitado).');
    await waitForActiveSessionOrEnter(page);

    console.log('[login] Sessão salva com sucesso em profiles/linkedin-chromium/.');
  } finally {
    await context.close().catch(() => undefined);
    releaseProfileLock();
  }
}

main().catch((err) => {
  console.error('Erro no login:', err);
  releaseProfileLock();
  process.exit(1);
});
