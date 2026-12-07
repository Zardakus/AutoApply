import type { BrowserContext } from 'playwright';
import type { CandidateProfile } from '../config/profile.js';
import type { JobRecord, JobRepository } from '../db/jobRepository.js';
import { runGreenhouseApplication, type ExternalOutcome } from './greenhouseRunner.js';
import { runInhireApplication } from './inhireRunner.js';
import { runLeverApplication } from './leverRunner.js';
import { resolveExternalApplyDestination } from './resolveExternalUrl.js';

/**
 * Orquestra o processamento de uma vaga externa aprovada:
 * 1. Resolve a URL real do portal ATS (enriquecendo o Dashboard mesmo para Gupy/Workday/Outros);
 * 2. Se for Greenhouse ou Lever, executa o preenchimento automático (dry-run ou envio real).
 */
export async function runExternalApplyForJob(
  context: BrowserContext,
  repo: JobRepository,
  profile: CandidateProfile,
  job: JobRecord,
  options: { dryRun: boolean; runId: number }
): Promise<{ outcome: ExternalOutcome; atsPlatform: string; externalUrl: string | null }> {
  const linkedinPage = context.pages()[0] ?? (await context.newPage());
  const resolved = await resolveExternalApplyDestination(context, linkedinPage, repo, job);

  if (resolved.status === 'expired' || resolved.status === 'already_applied') {
    return {
      outcome: resolved.status,
      atsPlatform: resolved.atsPlatform,
      externalUrl: resolved.externalUrl,
    };
  }

  if (resolved.status !== 'resolved' || !resolved.externalUrl) {
    if (resolved.externalPage) {
      await resolved.externalPage.close().catch(() => undefined);
    }
    return {
      outcome: 'unsupported_ats',
      atsPlatform: resolved.atsPlatform,
      externalUrl: null,
    };
  }

  const isSupported =
    resolved.atsPlatform === 'greenhouse' ||
    resolved.atsPlatform === 'lever' ||
    resolved.atsPlatform === 'inhire';
  if (!isSupported) {
    // Mantém como 'queued' no Radar Externo do Dashboard, agora com a URL direta e ATS classificado
    if (resolved.externalPage) {
      await resolved.externalPage.close().catch(() => undefined);
    }
    return {
      outcome: 'unsupported_ats',
      atsPlatform: resolved.atsPlatform,
      externalUrl: resolved.externalUrl,
    };
  }

  const targetPage = resolved.externalPage ?? (await context.newPage());
  try {
    let outcome: ExternalOutcome;
    if (resolved.atsPlatform === 'greenhouse') {
      outcome = await runGreenhouseApplication(targetPage, repo, profile, job, resolved.externalUrl, options);
    } else if (resolved.atsPlatform === 'lever') {
      outcome = await runLeverApplication(targetPage, repo, profile, job, resolved.externalUrl, options);
    } else {
      outcome = await runInhireApplication(targetPage, repo, profile, job, resolved.externalUrl, options);
    }

    return {
      outcome,
      atsPlatform: resolved.atsPlatform,
      externalUrl: resolved.externalUrl,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isTurnstileOrCaptcha = /turnstile|captcha|verify you are human/i.test(message);
    repo.markJobOutcome(job.id, 'needs_review', {
      lastError: isTurnstileOrCaptcha
        ? `Verificação humana (Cloudflare Turnstile / CAPTCHA) interceptou o formulário em ${resolved.atsPlatform}. Abra o link no Dashboard para concluir manualmente.`
        : `Erro ao preencher ${resolved.atsPlatform}: ${message.slice(0, 260)}`,
    });
    return {
      outcome: 'needs_review',
      atsPlatform: resolved.atsPlatform,
      externalUrl: resolved.externalUrl,
    };
  } finally {
    await targetPage.close().catch(() => undefined);
  }
}
