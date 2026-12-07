import { classifyAtsPlatform, extractAtsUrlFromDescription } from '../collector/atsClassifier.js';
import {
  fetchTextWithTimeout,
  isEligibleForBrazilRemote,
  isRelevantDotNetJob,
  stripHtmlToText,
  type ExternalSourceJob,
} from './types.js';

interface JobicyJob {
  id: number;
  url?: string;
  jobTitle?: string;
  companyName?: string;
  jobGeo?: string;
  jobIndustry?: string[];
  jobDescription?: string;
  jobExcerpt?: string;
  annualSalaryMin?: string | number;
  annualSalaryMax?: string | number;
  salaryCurrency?: string;
}

interface RemotiveJob {
  id: number;
  url?: string;
  title?: string;
  company_name?: string;
  tags?: string[];
  candidate_required_location?: string;
  salary?: string;
  description?: string;
}

export async function collectJobicyJobs(limit = 15): Promise<ExternalSourceJob[]> {
  const endpoints = [
    'https://jobicy.com/api/v2/remote-jobs?count=50&geo=brazil',
    'https://jobicy.com/api/v2/remote-jobs?count=50&geo=latam',
    'https://jobicy.com/api/v2/remote-jobs?count=50&geo=anywhere',
  ];

  const results: ExternalSourceJob[] = [];
  const seenIds = new Set<number>();

  for (const endpoint of endpoints) {
    if (results.length >= limit) break;
    const raw = await fetchTextWithTimeout(endpoint, { accept: 'application/json' });
    if (!raw) continue;

    let parsed: { jobs?: JobicyJob[] };
    try {
      parsed = JSON.parse(raw) as { jobs?: JobicyJob[] };
    } catch {
      continue;
    }

    for (const item of parsed.jobs ?? []) {
      if (results.length >= limit) break;
      if (!item.id || seenIds.has(item.id)) continue;
      seenIds.add(item.id);

      const title = stripHtmlToText(item.jobTitle ?? '');
      const company = stripHtmlToText(item.companyName ?? '');
      const url = item.url?.trim() ?? '';
      if (!title || !company || !url) continue;

      if (!isEligibleForBrazilRemote(item.jobGeo)) continue;

      const cleanDesc = stripHtmlToText(item.jobDescription || item.jobExcerpt || '');
      if (!isRelevantDotNetJob(title, cleanDesc, item.jobIndustry ?? [])) continue;

      const salaryNote =
        item.annualSalaryMin || item.annualSalaryMax
          ? `\nSalário anual: ${item.salaryCurrency || 'USD'} ${item.annualSalaryMin ?? '?'} - ${item.annualSalaryMax ?? '?'}`
          : '';
      const fullDesc = `${cleanDesc}${salaryNote}`.trim().slice(0, 12_000);
      const atsUrl = extractAtsUrlFromDescription(fullDesc);
      const externalApplyUrl = atsUrl ?? url;

      results.push({
        externalId: `jobicy:${item.id}`,
        source: 'jobicy',
        title,
        company,
        location: item.jobGeo ? `Remote (${item.jobGeo})` : 'Remote (LATAM/Global)',
        url,
        externalApplyUrl,
        atsPlatform: classifyAtsPlatform(externalApplyUrl, fullDesc),
        description: fullDesc,
      });
    }
  }

  return results;
}

export async function collectRemotiveJobs(limit = 15): Promise<ExternalSourceJob[]> {
  const endpoints = [
    'https://remotive.com/api/remote-jobs?category=software-dev&search=.net',
    'https://remotive.com/api/remote-jobs?category=software-dev&search=c%23',
    'https://remotive.com/api/remote-jobs?category=software-dev&search=dotnet',
  ];

  const results: ExternalSourceJob[] = [];
  const seenIds = new Set<number>();

  for (const endpoint of endpoints) {
    if (results.length >= limit) break;
    const raw = await fetchTextWithTimeout(endpoint, { accept: 'application/json' });
    if (!raw) continue;

    let parsed: { jobs?: RemotiveJob[] };
    try {
      parsed = JSON.parse(raw) as { jobs?: RemotiveJob[] };
    } catch {
      continue;
    }

    for (const item of parsed.jobs ?? []) {
      if (results.length >= limit) break;
      if (!item.id || seenIds.has(item.id)) continue;
      seenIds.add(item.id);

      const title = item.title?.trim() ?? '';
      const company = item.company_name?.trim() ?? '';
      const url = item.url?.trim() ?? '';
      if (!title || !company || !url) continue;

      if (!isEligibleForBrazilRemote(item.candidate_required_location)) continue;

      const cleanDesc = stripHtmlToText(item.description ?? '');
      if (!isRelevantDotNetJob(title, cleanDesc, item.tags ?? [])) continue;

      const salaryNote = item.salary ? `\nSalário informado: ${item.salary}` : '';
      const fullDesc = `${cleanDesc}${salaryNote}`.trim().slice(0, 12_000);
      const atsUrl = extractAtsUrlFromDescription(fullDesc);
      const externalApplyUrl = atsUrl ?? url;

      results.push({
        externalId: `remotive:${item.id}`,
        source: 'remotive',
        title,
        company,
        location: item.candidate_required_location
          ? `Remote (${item.candidate_required_location})`
          : 'Remote (Worldwide)',
        url,
        externalApplyUrl,
        atsPlatform: classifyAtsPlatform(externalApplyUrl, fullDesc),
        description: fullDesc,
      });
    }
  }

  return results;
}
