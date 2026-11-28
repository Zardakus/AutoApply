import { getDb } from './client.js';

export type RunMode = 'auto' | 'dry' | 'retry_review';
export type RunStatus =
  | 'running'
  | 'completed'
  | 'aborted_captcha'
  | 'aborted_rate_limit'
  | 'aborted_selector_error'
  | 'interrupted'
  | 'failed';

export type JobStatus =
  | 'discovered'
  | 'queued'
  | 'skipped_low_match'
  | 'applied'
  | 'already_applied'
  | 'expired'
  | 'needs_review'
  | 'failed';

export type AnswerSource = 'prefilled' | 'profile_rule' | 'llm_derived' | 'unmapped';

export interface JobRecord {
  id: number;
  linkedin_job_id: string;
  title: string;
  company: string;
  location: string | null;
  url: string;
  description: string;
  status: JobStatus;
  match_score: number | null;
  match_reason: string | null;
}

export class JobRepository {
  private db = getDb();

  createRun(mode: RunMode): number {
    const stmt = this.db.prepare(
      `INSERT INTO runs (mode, status) VALUES (?, 'running')`
    );
    return Number(stmt.run(mode).lastInsertRowid);
  }

  finishRun(
    runId: number,
    status: Exclude<RunStatus, 'running'>,
    counters: {
      discovered: number;
      applied: number;
      needsReview: number;
      skipped: number;
      failed: number;
    },
    errorMessage?: string
  ): void {
    this.db
      .prepare(
        `UPDATE runs
         SET finished_at = datetime('now'),
             status = ?,
             discovered_count = ?,
             applied_count = ?,
             needs_review_count = ?,
             skipped_count = ?,
             failed_count = ?,
             error_message = ?
         WHERE id = ?`
      )
      .run(
        status,
        counters.discovered,
        counters.applied,
        counters.needsReview,
        counters.skipped,
        counters.failed,
        errorMessage ?? null,
        runId
      );
  }

  countAppliedLast24h(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM jobs
         WHERE status = 'applied'
           AND applied_at >= datetime('now', '-24 hours')`
      )
      .get() as { total: number };
    return row.total;
  }

  hasJob(linkedinJobId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM jobs WHERE linkedin_job_id = ? LIMIT 1`)
      .get(linkedinJobId);
    return Boolean(row);
  }

  insertDiscoveredJob(input: {
    linkedinJobId: string;
    title: string;
    company: string;
    location: string | null;
    url: string;
    description: string;
    status?: 'discovered' | 'already_applied' | 'expired';
    runId: number;
  }): number | null {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs
         (linkedin_job_id, title, company, location, url, description, status, discovered_run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.linkedinJobId,
        input.title,
        input.company,
        input.location,
        input.url,
        input.description,
        input.status ?? 'discovered',
        input.runId
      );
    return result.changes > 0 ? Number(result.lastInsertRowid) : null;
  }

  listJobsByStatus(status: JobStatus, limit: number): JobRecord[] {
    return this.db
      .prepare(
        `SELECT id, linkedin_job_id, title, company, location, url, description, status, match_score, match_reason
         FROM jobs
         WHERE status = ?
         ORDER BY id ASC
         LIMIT ?`
      )
      .all(status, limit) as JobRecord[];
  }

  saveMatchResult(
    jobId: number,
    input: {
      score: number;
      matchedSkills: string[];
      missingSkills: string[];
      reason: string;
      status: 'queued' | 'skipped_low_match';
    }
  ): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET match_score = ?,
             matched_skills_json = ?,
             missing_skills_json = ?,
             match_reason = ?,
             status = ?
         WHERE id = ?`
      )
      .run(
        input.score,
        JSON.stringify(input.matchedSkills),
        JSON.stringify(input.missingSkills),
        input.reason,
        input.status,
        jobId
      );
  }

  markJobApplied(jobId: number, runId: number, screenshotPath: string | null): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'applied',
             applied_at = datetime('now'),
             applied_run_id = ?,
             screenshot_path = ?,
             last_error = NULL
         WHERE id = ?`
      )
      .run(runId, screenshotPath, jobId);
  }

  markJobOutcome(
    jobId: number,
    status: Exclude<JobStatus, 'applied'>,
    options?: { screenshotPath?: string | null; lastError?: string | null }
  ): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET status = ?,
             screenshot_path = COALESCE(?, screenshot_path),
             last_error = ?
         WHERE id = ?`
      )
      .run(status, options?.screenshotPath ?? null, options?.lastError ?? null, jobId);
  }

  upsertAnswer(input: {
    jobId: number;
    questionLabel: string;
    fieldType: string;
    isRequired: boolean;
    options?: string[];
    answerValue: string | null;
    source: AnswerSource;
  }): void {
    this.db
      .prepare(
        `INSERT INTO application_answers
         (job_id, question_label, field_type, is_required, options_json, answer_value, source)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id, question_label) DO UPDATE SET
           field_type = excluded.field_type,
           is_required = excluded.is_required,
           options_json = excluded.options_json,
           answer_value = excluded.answer_value,
           source = excluded.source`
      )
      .run(
        input.jobId,
        input.questionLabel,
        input.fieldType,
        input.isRequired ? 1 : 0,
        input.options ? JSON.stringify(input.options) : null,
        input.answerValue,
        input.source
      );
  }
}
