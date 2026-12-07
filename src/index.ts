import type { BrowserContext } from 'playwright';
import { getEnv } from './config/env.js';
import { loadProfile } from './config/profile.js';
import { EXTERNAL_SEARCH_QUERIES, SEARCH_QUERIES } from './config/searchQueries.js';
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
import {
  evaluateJobMatch,
  evaluateJobMatchBatch,
  evaluatePreFilters,
  type MatchResult,
} from './matcher/matchService.js';
import { AccountBlockedError, runEasyApplyForJob, SelectorFailureError } from './applier/easyApplyRunner.js';
import { runExternalApplyForJob } from './external/externalApplyRunner.js';
import { collectMultiSourceJobs } from './sources/multiSourceCollector.js';
import { isShutdownRequested, requestShutdown } from './runtime/shutdown.js';

/** Falhas seguidas da LLM na triagem antes de desistir do restante (provável cota esgotada). */
const MAX_CONSECUTIVE_LLM_FAILURES = 3;

function parseMode(): RunMode {
  const arg = process.argv.find((a) => a.startsWith('--mode='));
  const value = arg?.split('=')[1];
  if (
    value === 'dry' ||
    value === 'auto' ||
    value === 'retry_review' ||
    value === 'radar' ||
    value === 'external_dry' ||
    value === 'external_auto' ||
    value === 'sources'
  ) {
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

  const needsBrowser = mode !== 'sources';
  if (needsBrowser) {
    acquireProfileLock();
  }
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
    if (needsBrowser) {
      context = await openPersistentContext(env.HEADLESS);
    }

    // Estágio 1 e 2: Coleta e Triagem (em auto, dry, radar e sources)
    const isExternalApplyMode = mode === 'external_dry' || mode === 'external_auto';
    if (mode !== 'retry_review' && !isExternalApplyMode) {
      const isRadar = mode === 'radar';
      const isSources = mode === 'sources';
      const collectMode = isRadar || isSources ? 'external' : 'easy_apply';

      if (isSources) {
        const summary = await collectMultiSourceJobs(repo, {
          runId,
          maxPerSource: Math.max(15, env.MAX_JOBS_PER_RUN),
          shouldStop: isShutdownRequested,
        });
        counters.discovered = summary.totalInserted;
        console.log('[sources] Resumo da coleta multi-portal:', summary.bySource);
      } else if (context) {
        counters.discovered = await collectEasyApplyJobs(context, repo, {
          queries: isRadar ? EXTERNAL_SEARCH_QUERIES : SEARCH_QUERIES,
          maxJobsPerRun: env.MAX_JOBS_PER_RUN,
          maxPagesPerQuery: env.MAX_PAGES_PER_QUERY,
          runId,
          collectMode,
          shouldStop: isShutdownRequested,
        });
      }

      // Estágio 2: Triagem por Match (Pré-filtros locais + Batch Matching na LLM + Zod).
      // Falha numa vaga/lote não derruba o run: vagas não avaliadas seguem "discovered" para o próximo run.
      const matchFetchLimit = Math.max(env.MAX_JOBS_PER_RUN, env.MATCH_BATCH_SIZE * 5);
      const discoveredJobs = repo.listJobsByStatus('discovered', matchFetchLimit, collectMode);

      const persistMatch = (job: (typeof discoveredJobs)[number], match: MatchResult, tag = 'matcher') => {
        const nextStatus = match.score >= env.MATCH_THRESHOLD ? 'queued' : 'skipped_low_match';
        repo.saveMatchResult(job.id, {
          score: match.score,
          matchedSkills: match.matchedSkills,
          missingSkills: match.missingSkills,
          reason: match.reason,
          status: nextStatus,
        });
        if (nextStatus === 'skipped_low_match') counters.skipped++;
        console.log(`[${tag}] ${job.title} (${job.company}) -> score ${match.score} [${nextStatus}]`);
      };

      // 2A. Pré-filtros determinísticos locais (0 chamadas à IA)
      const jobsForLlm: typeof discoveredJobs = [];
      for (const job of discoveredJobs) {
        const preFiltered = evaluatePreFilters(job);
        if (preFiltered) {
          persistMatch(job, preFiltered, 'pre-filter');
        } else {
          jobsForLlm.push(job);
        }
      }

      // 2B. Avaliação em lotes (Batch Matching) para multiplicar o rendimento da cota diária (RPD)
      let consecutiveLlmFailures = 0;
      let stopMatching = false;

      for (let i = 0; i < jobsForLlm.length && !stopMatching; i += env.MATCH_BATCH_SIZE) {
        if (isShutdownRequested()) break;
        const batch = jobsForLlm.slice(i, i + env.MATCH_BATCH_SIZE);
        console.log(`[matcher] Avaliando lote de ${batch.length} vaga(s) em 1 chamada à LLM...`);

        let batchResults: Map<number, MatchResult> | null = null;
        try {
          batchResults = await evaluateJobMatchBatch(profile, batch);
          consecutiveLlmFailures = 0;
        } catch (err) {
          if (err instanceof LlmDailyQuotaError) {
            console.warn(
              `[matcher] ${err.message} Pulando o restante da triagem (${jobsForLlm.length - i} vaga(s) seguem "discovered") para iniciar os envios da fila.`
            );
            break;
          }
          console.warn(
            `[matcher] Falha no lote (${batch.length} vagas): ${errorMessageOf(err)}. Tentando avaliação individual como fallback...`
          );
        }

        const missingInBatch: typeof batch = [];
        for (const job of batch) {
          const match = batchResults?.get(job.id);
          if (match) {
            persistMatch(job, match);
          } else {
            missingInBatch.push(job);
          }
        }

        // Fallback individual caso o lote tenha falhado ou omitido algum jobId
        for (const job of missingInBatch) {
          if (isShutdownRequested()) break;
          try {
            const match = await evaluateJobMatch(profile, job);
            consecutiveLlmFailures = 0;
            persistMatch(job, match);
          } catch (err) {
            if (err instanceof LlmDailyQuotaError) {
              console.warn(
                `[matcher] ${err.message} A vaga ${job.title} (${job.company}) segue "discovered"; pulando o restante da triagem para iniciar os envios da fila.`
              );
              stopMatching = true;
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
              stopMatching = true;
              break;
            }
          }
        }
      }
    }

    // Estágio 3: Envio automático / Dry-Run
    if (isExternalApplyMode && context) {
      const isDry = mode === 'external_dry';
      const externalQueue = repo.listJobsByStatus('queued', env.MAX_JOBS_PER_RUN, 'external');
      console.log(
        `[external] Processando ${externalQueue.length} vaga(s) externa(s) na fila (modo: ${isDry ? 'dry-run' : 'auto'})...`
      );

      for (const job of externalQueue) {
        if (isShutdownRequested()) break;

        if (!isDry) {
          const extAppliedLast24h = repo.countAppliedLast24h('external');
          if (extAppliedLast24h >= env.MAX_DAILY_EXTERNAL_APPLIES) {
            console.log(
              `[quota] Limite de ${env.MAX_DAILY_EXTERNAL_APPLIES} candidaturas externas nas últimas 24h atingido.`
            );
            break;
          }
        }

        const res = await runExternalApplyForJob(context, repo, profile, job, {
          dryRun: isDry,
          runId,
        });

        if (res.outcome === 'applied') counters.applied++;
        if (res.outcome === 'needs_review') counters.needsReview++;
        if (res.outcome === 'failed') counters.failed++;

        console.log(
          `[external] ${job.title} (${job.company}) [${res.atsPlatform}] -> ${res.outcome}${
            res.externalUrl ? ` (${res.externalUrl})` : ''
          }`
        );

        if (!isShutdownRequested()) {
          await pauseBetweenJobs();
        }
      }
    } else if (mode !== 'radar' && mode !== 'sources' && context) {
      const targetStatus = mode === 'retry_review' ? 'needs_review' : 'queued';
      const queue = repo.listJobsByStatus(targetStatus, env.MAX_JOBS_PER_RUN, 'easy_apply');
      let consecutiveSelectorErrors = 0;

      for (const job of queue) {
        if (isShutdownRequested()) break;

        if (mode !== 'dry') {
          const appliedLast24h = repo.countAppliedLast24h('easy_apply');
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
    } else {
      const externalQueued = repo.listJobsByStatus('queued', 300, 'external').length;
      const label = mode === 'sources' ? '[sources] Coleta Multi-Portal' : '[radar] Radar Externo';
      console.log(
        `${label} concluído! Total de vagas externas aprovadas prontas no Dashboard: ${externalQueued}.`
      );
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
    if (needsBrowser) {
      releaseProfileLock();
    }
    console.log(`[cli] Run #${runId} encerrado com status "${finalStatus}". Resumo:`, counters);
  }
}

main().catch((err) => {
  console.error(`[fatal] ${errorMessageOf(err)}`);
  process.exitCode = 1;
});
