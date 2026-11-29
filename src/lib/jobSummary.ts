import type { JobRow } from '../db.js'

/** The job fields a list row or a machine reader receives; the row itself stays here. */
export interface JobSummary {
  id: string
  kind: string
  status: string
  repo: string
  createdAt: string
  finishedAt: string | null
  prUrl: string | null
  issueUrl: string | null
  reviewScore: number | null
  costUsd: number
}

export function jobSummary(job: JobRow): JobSummary {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    repo: job.repo_id,
    createdAt: job.created_at,
    finishedAt: job.finished_at,
    prUrl: job.pr_url,
    issueUrl: job.issue_url,
    reviewScore: job.review_score,
    costUsd: job.cost_usd,
  }
}
