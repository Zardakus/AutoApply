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
import { evaluateJobMatch } from './matcher/matchService.js';
import { runEasyApplyForJob, SelectorFailureError } from './applier/easyApplyRunner.js';

function parseMode(): RunMode {
  const arg = process.argv.find((a) => a.startsWith('--mode='));
  const value = arg?.split('=')[1];
  if (value === 'dry' || value === 'auto' || value === 'retry_review') {
    return value;
  }
  return 'dry';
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
  let interrupted = false;

  const handleSignal = (signal: string) => {
    console.warn(`\n[cli] Sinal ${signal} recebido. Encerrando com segurança...`);
    interrupted = true;
    finalStatus = 'interrupted';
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
      });

      // Estágio 2: Triagem por Match (LLM + Zod)
      const discoveredJobs = repo.listJobsByStatus('discovered', env.MAX_JOBS_PER_RUN);
      for (const job of discoveredJobs) {
        if (interrupted) break;
        const match = await evaluateJobMatch(profile, job);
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
      if (interrupted) break;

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

      if (!interrupted) {
        await pauseBetweenJobs();
      }
    }
  } catch (err) {
    if (err instanceof SecurityAbortError) {
      finalStatus = err.reason;
      errorMessage = err.message;
      console.error(`[security-abort] ${err.message}`);
    } else {
      finalStatus = 'failed';
      errorMessage = err instanceof Error ? err.message : String(err);
      console.error(`[fatal] ${errorMessage}`);
    }
  } finally {
    if (context) {
      await context.close().catch(() => undefined);
    }
    repo.finishRun(runId, finalStatus, counters, errorMessage);
    closeDb();
    releaseProfileLock();
    console.log(`[cli] Run #${runId} encerrado com status "${finalStatus}". Resumo:`, counters);
  }
}

main();
