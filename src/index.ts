import type { BrowserContext } from 'playwright';
import { getEnv } from './config/env.js';
import { loadProfile } from './config/profile.js';
import { SEARCH_QUERIES } from './config/searchQueries.js';
import { closeDb } from './db/client.js';
import { JobRepository, type RunMode, type RunStatus } from './db/jobRepository.js';
import {
  acquireProfileLock,
  openPersistentContext,
  releaseProfileLock,
  SecurityAbortError,
} from './browser/session.js';
import { pauseBetweenJobs } from './browser/humanize.js';
import { collectEasyApplyJobs } from './collector/linkedinCollector.js';
import { LlmDailyQuotaError } from './matcher/llmClient.js';
import { evaluateJobMatch } from './matcher/matchService.js';
import { AccountBlockedError, runEasyApplyForJob, SelectorFailureError } from './applier/easyApplyRunner.js';
import { isShutdownRequested, requestShutdown } from './runtime/shutdown.js';

/** Falhas seguidas da LLM na triagem antes de desistir do restante (provável cota esgotada). */
const MAX_CONSECUTIVE_LLM_FAILURES = 3;

function parseMode(): RunMode {
  const arg = process.argv.find((a) => a.startsWith('--mode='));
  const value = arg?.split('=')[1];
  if (value === 'dry' || value === 'auto' || value === 'retry_review') {
    return value;
  }
  return 'dry';
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function main(): Promise<void> {
  const mode = parseMode();
  const env = getEnv();
  const profile = loadProfile();
  const repo = new JobRepository();

  acquireProfileLock();
  const runId = repo.createRun(mode);

  const counters = {
    discovered: 0,
    applied: 0,
    needsReview: 0,
    skipped: 0,
    failed: 0,
  };

  let finalStatus: Exclude<RunStatus, 'running'> = 'completed';
  let errorMessage: string | undefined;
  let context: BrowserContext | null = null;

  const handleSignal = (signal: string) => {
    console.warn(
      `\n[cli] Sinal ${signal} recebido. Terminando a etapa atual e encerrando com segurança... (Ctrl+C de novo força a saída)`
    );
    requestShutdown();
  };
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));

  try {
    console.log(`[cli] Iniciando run #${runId} em modo "${mode}"...`);
    context = await openPersistentContext(env.HEADLESS);

    // Estágio 1: Coleta (exceto retry_review)
    if (mode !== 'retry_review') {
      counters.discovered = await collectEasyApplyJobs(context, repo, {
        queries: SEARCH_QUERIES,
        maxJobsPerRun: env.MAX_JOBS_PER_RUN,
        maxPagesPerQuery: env.MAX_PAGES_PER_QUERY,
        runId,
        shouldStop: isShutdownRequested,
      });

      // Estágio 2: Triagem por Match (LLM + Zod). Falha numa vaga não derruba o run:
      // ela continua "discovered" e é reavaliada no próximo run.
      const discoveredJobs = repo.listJobsByStatus('discovered', env.MAX_JOBS_PER_RUN);
      let consecutiveLlmFailures = 0;
      for (const job of discoveredJobs) {
        if (isShutdownRequested()) break;

        let match;
        try {
          match = await evaluateJobMatch(profile, job);
          consecutiveLlmFailures = 0;
        } catch (err) {
          if (err instanceof LlmDailyQuotaError) {
            console.warn(
              `[matcher] ${err.message} A vaga ${job.title} (${job.company}) segue "discovered"; pulando o restante da triagem para iniciar os envios da fila.`
            );
            break;
          }
          consecutiveLlmFailures++;
          console.warn(
            `[matcher] Falha ao avaliar ${job.title} (${job.company}): ${errorMessageOf(err)}. A vaga segue "discovered".`
          );
          if (consecutiveLlmFailures >= MAX_CONSECUTIVE_LLM_FAILURES) {
            console.error(
              `[matcher] ${consecutiveLlmFailures} falhas seguidas da LLM; pulando o restante da triagem neste run.`
            );
            break;
          }
          continue;
        }

        const nextStatus = match.score >= env.MATCH_THRESHOLD ? 'queued' : 'skipped_low_match';
        repo.saveMatchResult(job.id, {
          score: match.score,
          matchedSkills: match.matchedSkills,
          missingSkills: match.missingSkills,
          reason: match.reason,
          status: nextStatus,
        });
        if (nextStatus === 'skipped_low_match') counters.skipped++;
        console.log(`[matcher] ${job.title} (${job.company}) -> score ${match.score} [${nextStatus}]`);
      }
    }

    // Estágio 3: Envio automático / Dry-Run com checagem de cota por vaga
    const targetStatus = mode === 'retry_review' ? 'needs_review' : 'queued';
    const queue = repo.listJobsByStatus(targetStatus, env.MAX_JOBS_PER_RUN);
    let consecutiveSelectorErrors = 0;

    for (const job of queue) {
      if (isShutdownRequested()) break;

      if (mode !== 'dry') {
        const appliedLast24h = repo.countAppliedLast24h();
        if (appliedLast24h >= env.MAX_DAILY_APPLIES) {
          console.log(`[quota] Limite de ${env.MAX_DAILY_APPLIES} candidaturas nas últimas 24h atingido.`);
          break;
        }
      }

      try {
        const outcome = await runEasyApplyForJob(context, repo, profile, job, {
          dryRun: mode === 'dry',
          runId,
        });
        consecutiveSelectorErrors = 0;

        if (outcome === 'applied') counters.applied++;
        if (outcome === 'needs_review') counters.needsReview++;
        if (outcome === 'failed') counters.failed++;

        console.log(`[applier] ${job.title} (${job.company}) -> ${outcome}`);
      } catch (err) {
        if (err instanceof SelectorFailureError) {
          counters.failed++;
          consecutiveSelectorErrors++;
          if (consecutiveSelectorErrors >= env.MAX_CONSECUTIVE_SELECTOR_ERRORS) {
            finalStatus = 'aborted_selector_error';
            errorMessage = `${consecutiveSelectorErrors} falhas consecutivas de seletor DOM.`;
            console.error(`[circuit-breaker] ${errorMessage}`);
            break;
          }
        } else {
          throw err;
        }
      }

      if (!isShutdownRequested()) {
        await pauseBetweenJobs();
      }
    }
  } catch (err) {
    if (err instanceof SecurityAbortError) {
      finalStatus = err.reason;
      errorMessage = err.message;
      console.error(`[security-abort] ${err.message}`);
    } else if (err instanceof AccountBlockedError) {
      finalStatus = 'failed';
      errorMessage = err.message;
      console.error(`[conta] ${err.message}`);
    } else if (isShutdownRequested()) {
      // Erro causado pelo próprio encerramento (ex.: navegador fechando): não é falha.
      errorMessage = errorMessageOf(err);
    } else {
      finalStatus = 'failed';
      errorMessage = errorMessageOf(err);
      console.error(`[fatal] ${errorMessage}`);
    }
  } finally {
    if (isShutdownRequested() && finalStatus === 'completed') {
      finalStatus = 'interrupted';
    }
    if (context) {
      await context.close().catch(() => undefined);
    }
    repo.finishRun(runId, finalStatus, counters, errorMessage);
    closeDb();
    releaseProfileLock();
    console.log(`[cli] Run #${runId} encerrado com status "${finalStatus}". Resumo:`, counters);
  }
}

main().catch((err) => {
  console.error(`[fatal] ${errorMessageOf(err)}`);
  process.exitCode = 1;
});
