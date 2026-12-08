#!/usr/bin/env node
// #1760: repaint `approval-line` at a pull request head after a comment.
//
//   GITHUB_TOKEN=... node scripts/approval-line-comment.mjs --pr 12
//
// `approval-line` is judged from the comment timeline (`#1503`), and its workflow
// runs on `pull_request` and `merge_group` only. A row posted as a comment
// therefore starts no run: the red check at the head stays red, and the merge
// waits on a check nobody asked to re-evaluate (`#1758`, 90 minutes lost).
//
// This step takes the one action that helps: re-run the newest completed
// `Approval line` run at the current head through the API. That run is the same
// event shape, so the re-run answers under `pull_request` and lands its check on
// the pull request head; it reads the whole timeline again, which is where the new
// row is. One re-run covers every comment posted before it started.
//
// The `issue_comment` trigger lives in
// `.github/workflows/approval-line-comment.yml`, not in `approval-line.yml`: a job
// started by a comment publishes its check on the default branch's head, and a
// skipped job still publishes one (`#1350`).
import { appendFileSync } from 'node:fs'

import { apiClient, arg, pullRequestNumber, readEvent } from './lib/gate-env.mjs'
import { approvalLineRepaintPlan } from './lib/approval-line-repaint.mjs'

const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const REPO = process.env.GITHUB_REPOSITORY ?? ''
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const EVENT = process.env.GITHUB_EVENT_PATH ?? ''
const CURRENT_RUN = process.env.GITHUB_RUN_ID ?? ''
const MAX_PAGES = 10

// The summary carries a constant, never a response body: the detail can quote an
// API message, and `scripts/pr-lint.mjs` settled that class with a fixed sentence
// in the summary and the reason in the log.
const SUMMARY_OK = 'approval-line-comment: ok\n'
const SUMMARY_FAIL = 'approval-line-comment: FAIL — see the job log\n'

function report(line, ok) {
  if (ok) console.log(line)
  else console.error(line)
  if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, ok ? SUMMARY_OK : SUMMARY_FAIL)
  }
}

function stop(code, message) {
  report(`approval-line-comment: ${message}`, code === 0)
  process.exit(code)
}

if (TOKEN === '') stop(1, 'GITHUB_TOKEN is not set')
if (REPO === '') stop(1, 'GITHUB_REPOSITORY is not set')

const event = readEvent(EVENT)
const prNumber = pullRequestNumber(event, arg(process.argv, '--pr', undefined))
// A comment on a plain issue carries `issue.number` and no pull request, and the
// workflow's `if:` keeps this job from starting there at all. If it runs anyway, a
// red check would be the only trace of a guard that worked, so this is the one
// silent exit 0.
if (!Number.isInteger(prNumber) || prNumber <= 0) {
  stop(0, 'not a pull request comment; nothing to repaint')
}

const api = apiClient({ token: TOKEN, base: API, userAgent: 'fledge-approval-line-comment' })
const pr = await api(`/repos/${REPO}/pulls/${String(prNumber)}`)
  .catch((error) => stop(1, `cannot read the pull request: ${error.message}`))
const headSha = String(pr?.head?.sha ?? '')
if (headSha === '') stop(1, `pull request ${String(prNumber)} has no head SHA`)

// Paged: a short page is the end of the list, and a full last page means the list
// is longer than the pages read — so the newest run may be one nobody saw, and
// guessing another one repaints the wrong attempt.
const runs = []
for (let page = 1; page <= MAX_PAGES; page += 1) {
  const listed = await api(`/repos/${REPO}/actions/runs?head_sha=${headSha}&per_page=100&page=${String(page)}`)
    .catch((error) => stop(1, `cannot list the workflow runs at ${headSha}: ${error.message}`))
  const batch = Array.isArray(listed?.workflow_runs) ? listed.workflow_runs : []
  runs.push(...batch)
  if (batch.length < 100) break
  if (page === MAX_PAGES) stop(1, `the runs at ${headSha} are longer than the pages read; refusing to guess which one is newest`)
}

const plan = approvalLineRepaintPlan(runs, CURRENT_RUN)
if (plan.action === 'absent') stop(0, `nothing to repaint at ${headSha} — ${plan.reason}`)
if (plan.action === 'busy') stop(0, `STATE=busy — ${plan.reason}`)

await api(`/repos/${REPO}/actions/runs/${String(plan.runId)}/rerun`, { method: 'POST' })
  .catch((error) => stop(1, `cannot re-run ${String(plan.runId)}: ${error.message}`))
stop(0, `STATE=repainted run=${String(plan.runId)} attempt=${String(plan.attempt)}->${String(plan.attempt + 1)} — the re-run reads the new comment and repaints approval-line at ${headSha}`)
