import { classifyAtsPlatform, extractAtsUrlFromDescription } from '../collector/atsClassifier.js';
import {
  fetchTextWithTimeout,
  isRelevantDotNetJob,
  type ExternalSourceJob,
} from './types.js';

interface GitHubIssue {
  number: number;
  title?: string;
  body?: string | null;
  html_url?: string;
  created_at?: string;
  pull_request?: unknown;
  labels?: Array<{ name?: string }>;
}

const GITHUB_VAGAS_REPOS = ['backend-br/vagas', 'dotnetdevbr/vagas'];
const MAX_AGE_DAYS = 90;

function extractCompanyFromIssueTitle(title: string): string {
  // Padrões comuns: "[Remoto] Dev .NET Pleno na Empresa X" ou "[Remoto] Dev .NET - Empresa X"
  const naMatch = title.match(/\b(?:na|no|at|@)\s+([^|\[\]()]+)$/i);
  if (naMatch?.[1]) return naMatch[1].trim();
  const dashParts = title.split(/\s[-–—|]\s/);
  if (dashParts.length >= 2) {
    const last = dashParts[dashParts.length - 1]?.trim();
    if (last && last.length <= 45) return last;
  }
  return 'Empresa via GitHub Vagas';
}

export async function collectGithubVagasJobs(limit = 15): Promise<ExternalSourceJob[]> {
  const results: ExternalSourceJob[] = [];
  const cutoffMs = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

  for (const repo of GITHUB_VAGAS_REPOS) {
    if (results.length >= limit) break;
    const raw = await fetchTextWithTimeout(
      `https://api.github.com/repos/${repo}/issues?state=open&per_page=100`,
      { accept: 'application/vnd.github+json' }
    );
    if (!raw) continue;

    let issues: GitHubIssue[];
    try {
      issues = JSON.parse(raw) as GitHubIssue[];
    } catch {
      continue;
    }
    if (!Array.isArray(issues)) continue;

    for (const issue of issues) {
      if (results.length >= limit) break;
      if (issue.pull_request) continue;
      if (!issue.title || !issue.html_url) continue;

      if (issue.created_at) {
        const createdMs = Date.parse(issue.created_at);
        if (!Number.isNaN(createdMs) && createdMs < cutoffMs) continue;
      }

      const labels = (issue.labels ?? []).map((l) => l.name ?? '').filter(Boolean);
      const body = (issue.body ?? '').trim();
      if (!isRelevantDotNetJob(issue.title, body, labels)) continue;

      // Garante que seja remoto ou Goiânia/GO (evita vagas presenciais em outras cidades)
      const headerAndLabels = `${issue.title} ${labels.join(' ')}`.toLowerCase();
      const isRemoteOrLocal =
        /\b(remoto|remote|home\s*office|anywhere|goi[âa]nia|goi[áa]s)\b/i.test(headerAndLabels) ||
        /\b(100%\s*remoto|totalmente\s*remoto|trabalho\s*remoto)\b/i.test(body);
      if (!isRemoteOrLocal) continue;

      const atsUrl = extractAtsUrlFromDescription(body);
      const externalApplyUrl = atsUrl ?? issue.html_url;
      const atsPlatform = classifyAtsPlatform(externalApplyUrl, body);
      const company = extractCompanyFromIssueTitle(issue.title);

      results.push({
        externalId: `github:${repo}#${issue.number}`,
        source: 'github_vagas',
        title: issue.title.trim(),
        company,
        location: 'Remoto (Brasil)',
        url: issue.html_url,
        externalApplyUrl,
        atsPlatform,
        description: body.slice(0, 12_000) || issue.title,
      });
    }
  }

  return results;
}
