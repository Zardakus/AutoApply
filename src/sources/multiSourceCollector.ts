import { classifyAtsPlatform } from '../collector/atsClassifier.js';
import type { JobRepository } from '../db/jobRepository.js';
import { collectGithubVagasJobs } from './githubVagasCollector.js';
import { collectGupyJobs } from './gupyCollector.js';
import { collectHimalayasJobs } from './himalayasCollector.js';
import { collectJobicyJobs, collectRemotiveJobs } from './internationalApisCollector.js';
import type { ExternalSourceJob } from './types.js';

export interface MultiSourceSummary {
  totalInserted: number;
  bySource: Record<string, { fetched: number; inserted: number; error?: string }>;
}

export async function collectMultiSourceJobs(
  repo: JobRepository,
  options: { runId: number; maxPerSource?: number; shouldStop?: () => boolean }
): Promise<MultiSourceSummary> {
  const maxPerSource = options.maxPerSource ?? 20;
  const collectors: Array<{ name: string; run: () => Promise<ExternalSourceJob[]> }> = [
    { name: 'gupy', run: () => collectGupyJobs(maxPerSource) },
    { name: 'programathor', run: () => import('./programathorCollector.js').then((m) => m.collectProgramathorJobs(maxPerSource)) },
    { name: 'himalayas', run: () => collectHimalayasJobs(maxPerSource) },
    { name: 'jobicy', run: () => collectJobicyJobs(maxPerSource) },
    { name: 'remotive', run: () => collectRemotiveJobs(maxPerSource) },
    { name: 'github_vagas', run: () => collectGithubVagasJobs(maxPerSource) },
  ];

  const bySource: MultiSourceSummary['bySource'] = {};
  let totalInserted = 0;

  for (const collector of collectors) {
    if (options.shouldStop?.()) break;
    console.log(`[sources] Coletando vagas em "${collector.name}"...`);

    let jobs: ExternalSourceJob[] = [];
    try {
      jobs = await collector.run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[sources] Falha ao coletar "${collector.name}": ${msg}`);
      bySource[collector.name] = { fetched: 0, inserted: 0, error: msg };
      continue;
    }

    let inserted = 0;
    for (const job of jobs) {
      if (repo.hasJob(job.externalId)) continue;
      if (repo.hasExternalDuplicate(job.externalApplyUrl, job.company, job.title)) continue;

      const atsPlatform =
        job.atsPlatform ?? classifyAtsPlatform(job.externalApplyUrl ?? job.url, job.description);

      const newId = repo.insertDiscoveredJob({
        linkedinJobId: job.externalId,
        title: job.title,
        company: job.company,
        location: job.location,
        url: job.url,
        description: job.description,
        status: 'discovered',
        applyType: 'external',
        source: job.source,
        externalApplyUrl: job.externalApplyUrl ?? job.url,
        atsPlatform,
        runId: options.runId,
      });

      if (newId) {
        inserted++;
        totalInserted++;
      }
    }

    bySource[collector.name] = { fetched: jobs.length, inserted };
    console.log(
      `[sources] "${collector.name}": ${jobs.length} vaga(s) relevantes encontradas, ${inserted} nova(s) inserida(s).`
    );
  }

  return { totalInserted, bySource };
}
