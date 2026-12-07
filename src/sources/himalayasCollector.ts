import { classifyAtsPlatform, extractAtsUrlFromDescription } from '../collector/atsClassifier.js';
import {
  fetchTextWithTimeout,
  isEligibleForBrazilRemote,
  isRelevantDotNetJob,
  stripHtmlToText,
  type ExternalSourceJob,
} from './types.js';

interface HimalayasJob {
  guid?: string;
  title?: string;
  excerpt?: string;
  description?: string;
  companyName?: string;
  employmentType?: string;
  minSalary?: number | null;
  maxSalary?: number | null;
  currency?: string | null;
  locationRestrictions?: string[];
  categories?: string[];
  applicationLink?: string;
}

const HIMALAYAS_QUERIES = [
  'https://himalayas.app/jobs/api/search?q=.net&country=Brazil&limit=20',
  'https://himalayas.app/jobs/api/search?q=csharp&country=Brazil&limit=20',
  'https://himalayas.app/jobs/api/search?q=dotnet&worldwide=true&limit=20',
  'https://himalayas.app/jobs/api/search?q=csharp&worldwide=true&limit=20',
];

export async function collectHimalayasJobs(limit = 20): Promise<ExternalSourceJob[]> {
  const results: ExternalSourceJob[] = [];
  const seenKeys = new Set<string>();

  for (const endpoint of HIMALAYAS_QUERIES) {
    if (results.length >= limit) break;
    const raw = await fetchTextWithTimeout(endpoint, { accept: 'application/json' });
    if (!raw) continue;

    let parsed: { jobs?: HimalayasJob[] };
    try {
      parsed = JSON.parse(raw) as { jobs?: HimalayasJob[] };
    } catch {
      continue;
    }

    for (const item of parsed.jobs ?? []) {
      if (results.length >= limit) break;
      const title = item.title?.trim() ?? '';
      const company = item.companyName?.trim() ?? '';
      const appLink = item.applicationLink?.trim() ?? '';
      if (!title || !company || !appLink) continue;

      const dedupeKey = item.guid || `${company.toLowerCase()}::${title.toLowerCase()}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      if (!isEligibleForBrazilRemote(item.locationRestrictions)) continue;

      const cleanDesc = stripHtmlToText(item.description || item.excerpt || '');
      if (!isRelevantDotNetJob(title, cleanDesc, item.categories ?? [])) continue;

      const salaryInfo =
        item.minSalary || item.maxSalary
          ? `\nCompensação informada: ${item.currency || 'USD'} ${item.minSalary ?? '?'} - ${item.maxSalary ?? '?'}`
          : '';
      const locText =
        item.locationRestrictions && item.locationRestrictions.length > 0
          ? item.locationRestrictions.slice(0, 5).join(', ')
          : 'Remote (Worldwide)';

      const fullDesc = `${cleanDesc}${salaryInfo}\nLocais aceitos: ${locText}`.trim().slice(0, 12_000);
      const atsUrlInDesc = extractAtsUrlFromDescription(fullDesc);
      const externalApplyUrl = atsUrlInDesc ?? appLink;
      const atsPlatform = classifyAtsPlatform(externalApplyUrl, fullDesc);

      const safeId = (item.guid || appLink).replace(/^https?:\/\//i, '').slice(0, 120);

      results.push({
        externalId: `himalayas:${safeId}`,
        source: 'himalayas',
        title,
        company,
        location: `Remote (${locText})`,
        url: appLink,
        externalApplyUrl,
        atsPlatform,
        description: fullDesc,
      });
    }
  }

  return results;
}
