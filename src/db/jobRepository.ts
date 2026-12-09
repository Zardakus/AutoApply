import { getDb } from './client.js';

export type RunMode =
  | 'auto'
  | 'dry'
  | 'retry_review'
  | 'radar'
  | 'external_dry'
  | 'external_auto'
  | 'sources';
export type ApplyType = 'easy_apply' | 'external';
export type JobSource =
  | 'linkedin'
  | 'gupy'
  | 'programathor'
  | 'himalayas'
  | 'jobicy'
  | 'remotive'
  | 'github_vagas';
export type AtsPlatform =
  | 'greenhouse'
  | 'lever'
  | 'inhire'
  | 'gupy'
  | 'ashby'
  | 'workday'
  | 'smartrecruiters'
  | 'other';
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

export type FollowUpStatus =
  | 'watching'
  | 'email_received'
  | 'interview'
  | 'offer'
  | 'rejected'
  | 'archived';

export interface ApplicationAnswerRecord {
  id: number;
  job_id: number;
  question_label: string;
  field_type: string;
  is_required: number;
  options_json: string | null;
  answer_value: string | null;
  source: AnswerSource;
  created_at: string;
}

export interface DashboardJobRecord {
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
  matched_skills_json: string | null;
  missing_skills_json: string | null;
  screenshot_path: string | null;
  last_error: string | null;
  apply_type: ApplyType;
  source: JobSource;
  external_apply_url: string | null;
  ats_platform: AtsPlatform | null;
  discovered_at: string;
  applied_at: string | null;
  updated_at: string;
  follow_up_status: FollowUpStatus;
  follow_up_notes: string | null;
  follow_up_updated_at: string | null;
  answers: ApplicationAnswerRecord[];
}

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
  apply_type: ApplyType;
  source: JobSource;
  external_apply_url: string | null;
  ats_platform: AtsPlatform | null;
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

  countAppliedLast24h(applyType?: ApplyType): number {
    if (applyType) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM jobs
           WHERE status = 'applied'
             AND COALESCE(apply_type, 'easy_apply') = ?
             AND date(applied_at, 'localtime') = date('now', 'localtime')`
        )
        .get(applyType) as { total: number };
      return row.total;
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM jobs
         WHERE status = 'applied'
           AND COALESCE(apply_type, 'easy_apply') = 'easy_apply'
           AND date(applied_at, 'localtime') = date('now', 'localtime')`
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

  hasExternalDuplicate(
    externalApplyUrl: string | null,
    company: string,
    title: string
  ): boolean {
    if (externalApplyUrl) {
      const normalizedUrl = externalApplyUrl.split('?')[0].replace(/\/+$/, '');
      const urlRow = this.db
        .prepare(
          `SELECT 1 FROM jobs
           WHERE external_apply_url = ?
              OR url = ?
              OR external_apply_url LIKE ?
           LIMIT 1`
        )
        .get(externalApplyUrl, externalApplyUrl, `${normalizedUrl}%`);
      if (urlRow) return true;
    }

    const compNorm = company.trim().toLowerCase();
    const titleNorm = title.trim().toLowerCase();
    if (compNorm && titleNorm) {
      const sameRow = this.db
        .prepare(
          `SELECT 1 FROM jobs
           WHERE LOWER(TRIM(company)) = ? AND LOWER(TRIM(title)) = ?
           LIMIT 1`
        )
        .get(compNorm, titleNorm);
      if (sameRow) return true;
    }

    return false;
  }

  insertDiscoveredJob(input: {
    linkedinJobId: string;
    title: string;
    company: string;
    location: string | null;
    url: string;
    description: string;
    status?: 'discovered' | 'already_applied' | 'expired';
    applyType?: ApplyType;
    source?: JobSource;
    externalApplyUrl?: string | null;
    atsPlatform?: AtsPlatform | null;
    runId: number;
  }): number | null {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs
         (linkedin_job_id, title, company, location, url, description, status, apply_type, source, external_apply_url, ats_platform, discovered_run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.linkedinJobId,
        input.title,
        input.company,
        input.location,
        input.url,
        input.description,
        input.status ?? 'discovered',
        input.applyType ?? 'easy_apply',
        input.source ?? 'linkedin',
        input.externalApplyUrl ?? null,
        input.atsPlatform ?? null,
        input.runId
      );
    return result.changes > 0 ? Number(result.lastInsertRowid) : null;
  }

  listJobsByStatus(status: JobStatus, limit: number, applyType?: ApplyType): JobRecord[] {
    const order = status === 'queued' ? 'DESC' : 'ASC';
    if (applyType) {
      return this.db
        .prepare(
          `SELECT id, linkedin_job_id, title, company, location, url, description, status, match_score, match_reason,
                  COALESCE(apply_type, 'easy_apply') AS apply_type,
                  COALESCE(source, 'linkedin') AS source,
                  external_apply_url, ats_platform
           FROM jobs
           WHERE status = ? AND COALESCE(apply_type, 'easy_apply') = ?
           ORDER BY id ${order}
           LIMIT ?`
        )
        .all(status, applyType, limit) as JobRecord[];
    }
    return this.db
      .prepare(
        `SELECT id, linkedin_job_id, title, company, location, url, description, status, match_score, match_reason,
                COALESCE(apply_type, 'easy_apply') AS apply_type,
                COALESCE(source, 'linkedin') AS source,
                external_apply_url, ats_platform
         FROM jobs
         WHERE status = ?
         ORDER BY id ${order}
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
             follow_up_status = COALESCE(follow_up_status, 'watching'),
             last_error = NULL
         WHERE id = ?`
      )
      .run(runId, screenshotPath, jobId);
  }

  listDashboardJobs(): DashboardJobRecord[] {
    const jobs = this.db
      .prepare(
        `SELECT
           id,
           linkedin_job_id,
           title,
           company,
           location,
           url,
           description,
           status,
           match_score,
           match_reason,
           matched_skills_json,
           missing_skills_json,
           screenshot_path,
           last_error,
           COALESCE(apply_type, 'easy_apply') AS apply_type,
           COALESCE(source, 'linkedin') AS source,
           external_apply_url,
           ats_platform,
           discovered_at,
           applied_at,
           updated_at,
           COALESCE(follow_up_status, 'watching') AS follow_up_status,
           follow_up_notes,
           follow_up_updated_at
         FROM jobs
         ORDER BY COALESCE(applied_at, discovered_at) DESC, id DESC`
      )
      .all() as Omit<DashboardJobRecord, 'answers'>[];

    const allAnswers = this.db
      .prepare(
        `SELECT id, job_id, question_label, field_type, is_required, options_json, answer_value, source, created_at
         FROM application_answers
         ORDER BY id ASC`
      )
      .all() as ApplicationAnswerRecord[];

    const answersByJob = new Map<number, ApplicationAnswerRecord[]>();
    for (const ans of allAnswers) {
      const list = answersByJob.get(ans.job_id) ?? [];
      list.push(ans);
      answersByJob.set(ans.job_id, list);
    }

    return jobs.map((job) => ({
      ...job,
      answers: answersByJob.get(job.id) ?? []
    }));
  }

  updateFollowUp(
    jobId: number,
    followUpStatus: FollowUpStatus,
    followUpNotes: string | null
  ): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET follow_up_status = ?,
             follow_up_notes = ?,
             follow_up_updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(followUpStatus, followUpNotes, jobId);
  }

  markManualApplied(jobId: number, notes?: string | null): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'applied',
             applied_at = COALESCE(applied_at, datetime('now')),
             follow_up_status = COALESCE(follow_up_status, 'watching'),
             follow_up_notes = COALESCE(?, follow_up_notes),
             follow_up_updated_at = datetime('now'),
             last_error = NULL
         WHERE id = ?`
      )
      .run(notes ?? null, jobId);
  }

  dismissExternalJob(jobId: number): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'skipped_low_match',
             follow_up_status = 'archived',
             follow_up_updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(jobId);
  }

  updateExternalDestination(
    jobId: number,
    externalApplyUrl: string | null,
    atsPlatform: AtsPlatform
  ): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET external_apply_url = COALESCE(?, external_apply_url),
             ats_platform = ?
         WHERE id = ?`
      )
      .run(externalApplyUrl, atsPlatform, jobId);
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
