import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { acquireProfileLock, openPersistentContext, releaseProfileLock } from '../browser/session.js';

async function main(): Promise<void> {
  acquireProfileLock();
  const context = await openPersistentContext(false);
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded' });

    const rl = readline.createInterface({ input, output });
    console.log('\nFaça login manualmente no LinkedIn (incluindo 2FA, se solicitado).');
    await rl.question('Quando o feed carregar normalmente, pressione ENTER aqui para salvar a sessão... ');
    rl.close();

    console.log('Sessão salva com sucesso em profiles/linkedin-chromium/.');
  } finally {
    await context.close();
    releaseProfileLock();
  }
}

main().catch((err) => {
  console.error('Erro no login:', err);
  releaseProfileLock();
  process.exit(1);
});
