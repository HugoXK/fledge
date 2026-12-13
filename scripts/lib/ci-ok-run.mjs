// #855: the verdict that gates a merge is computed outside the run it judges.
//
// `ci-ok` used to be a job inside `ci.yml` and nothing else, and GitHub takes a
// `pull_request` workflow file from the pull request's own tree. A head could
// therefore rewrite the aggregate's `run:` line to `exit 0` and produce a green
// verdict about itself; the base-tree checkout covered the scripts, not the
// workflow that calls them.
//
// `ci-ok-publish.yml` runs on `workflow_run`, so its file always comes from the
// default branch, and it publishes the `ci-ok` check run itself. This module is
// the part that has to be right: the finished run reports job *names*, not the
// `needs` keys `scripts/ci-ok.mjs` evaluates, and the head's own aggregate job
// is evidence about nothing.
//
// The rule that keeps it honest: a required job is matched by the name the base
// branch's copy of `ci.yml` gives it. A head that deletes or renames one is a
// missing required job, which is red — the same answer as deleting it from
// `needs` inside the run.

import { REQUIRED_JOBS, SKIP_WHEN, SKIPPABLE_ON, evaluate } from '../ci-ok.mjs'

/** The required context this module's verdict is published under. */
export const REQUIRED_CHECK = 'ci-ok'

/** The name the in-run aggregate takes once the publisher is installed. Either
 *  name answers `null` below: the head's own aggregate is never evidence. */
export const HEAD_AGGREGATE_JOB = 'ci-ok-head'

/** The one status a published check run carries. The API takes a fixed
 *  vocabulary; this module writes the literal rather than forwarding whatever a
 *  finished run reported. */
export const CHECK_STATUS = 'completed'

/** The only conclusions this publisher may send, keyed by its own verdict. */
export const CHECK_CONCLUSIONS = Object.freeze({ pass: 'success', fail: 'failure' })

// The run id arrives as text (an argument or an env var), so it is parsed here
// once, as digits only, and never becomes part of a request path unvalidated.
const RUN_ID = /^[1-9][0-9]{0,17}$/

// Only a plain https URL may be quoted in the summary.
const RUN_URL = /^https:\/\/[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]{1,300}$/

/**
 * The run this publisher judges, from `--run <id>` or `CI_OK_RUN_ID`.
 * `ci-ok-publish.yml` sets the variable from `github.event.workflow_run.id`, so
 * the ids come from the workflow that started the job and no file is read.
 */
export function runIdFrom(input = {}) {
  const args = Array.isArray(input.args) ? input.args : []
  const env = input.env ?? {}
  const index = args.indexOf('--run')
  const raw = index !== -1 && args[index + 1] !== undefined
    ? args[index + 1]
    : typeof env.CI_OK_RUN_ID === 'string' ? env.CI_OK_RUN_ID : ''
  if (typeof raw !== 'string' || !RUN_ID.test(raw)) {
    throw new Error(`the triggered run id must be a positive decimal integer, got ${JSON.stringify(String(raw).slice(0, 40))}`)
  }
  const id = Number(raw)
  if (!Number.isSafeInteger(id)) throw new Error('the triggered run id is not a safe integer')
  return id
}

// A matrix leg displays as `test (24)` while `needs` calls it `test`.
const MATRIX_TEST = /^test \(.+\)$/

/**
 * The `needs` key a finished run's job name stands for, or `null` when the job
 * is not one of the required jobs. `ci-ok`/`ci-ok-head` answer `null` on
 * purpose: the head's own aggregate cannot be evidence for the aggregate.
 */
export function jobKey(name, required = REQUIRED_JOBS) {
  if (typeof name !== 'string' || name === '') return null
  if (required.includes(name)) return name
  if (MATRIX_TEST.test(name) && required.includes('test')) return 'test'
  return null
}

/** The word an unsettled job object gets. `pending` is red, and it is not
 *  `missing`: the job exists and the API has not settled it, so a reader must
 *  not go looking for a job that did run (#1273). `missing` is reserved for a
 *  required context with no job object at all. */
export const PENDING = 'pending'

const SETTLED = 'completed'

// A job object that has not settled is pending; one that settled with no
// conclusion is pending too, because no conclusion is not a pass. `missing` is
// left to `needsFromJobs`, which omits a context it saw no object for.
function resultOf(job) {
  if (job === null || typeof job !== 'object') return 'missing'
  if (job.status !== SETTLED) return PENDING
  return typeof job.conclusion === 'string' && job.conclusion !== '' ? job.conclusion : PENDING
}

// The values a check-run summary may quote. Anything else the API returns is
// named `unknown`, so the request body never carries an unvalidated job string.
const JOB_STATUSES = new Set(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending'])
const JOB_CONCLUSIONS = new Set([
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
])
const COMPLETED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

function summaryWord(value, allowed) {
  return typeof value === 'string' && allowed.has(value) ? value : 'unknown'
}

/** Every job object seen for a required context, in the order the API returned
 *  them. The published summary quotes this list, so "two conclusions" can be
 *  told from "no conclusions" without re-querying the API (#1273). */
export function conclusionsSeen(jobs, required = REQUIRED_JOBS) {
  const seen = []
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const key = jobKey(job?.name, required)
    if (key === null) continue
    seen.push({
      key,
      name: typeof job?.name === 'string' ? job.name : '',
      id: Number.isSafeInteger(job?.id) && job.id > 0 ? job.id : null,
      status: summaryWord(job?.status, JOB_STATUSES),
      conclusion: summaryWord(job?.conclusion, JOB_CONCLUSIONS),
      completedAt: typeof job?.completed_at === 'string' && COMPLETED_AT.test(job.completed_at) ? job.completed_at : '',
      result: resultOf(job),
    })
  }
  return seen
}

// Two legs of one required job must not be able to hide each other's red: the
// worse of them is the one reported. `success` yields to anything, `skipped`
// yields to a real failure, and the first real failure stands.
function worse(left, right) {
  if (left === 'success') return right
  if (right === 'success') return left
  if (left === 'skipped') return right
  if (right === 'skipped') return left
  return left
}

// Two objects for one display name are two attempts at the same context: the
// newest settled conclusion is the reading (#1273). When the two cannot be
// ordered, the worse result stands — an unreadable pair is never resolved to
// the greener one.
function newest(first, second) {
  const left = Date.parse(first.completedAt)
  const right = Date.parse(second.completedAt)
  if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left > right ? first : second
  return { ...first, result: worse(first.result, second.result) }
}

/**
 * Build the `needs` shape `scripts/ci-ok.mjs` evaluates from a finished run's
 * job list. A required job absent from the list stays absent, which the
 * evaluator already reports as missing.
 */
export function needsFromJobs(jobs, required = REQUIRED_JOBS) {
  const perKey = new Map()
  for (const entry of conclusionsSeen(jobs, required)) {
    let perName = perKey.get(entry.key)
    if (perName === undefined) {
      perName = new Map()
      perKey.set(entry.key, perName)
    }
    const current = perName.get(entry.name)
    if (current === undefined) {
      perName.set(entry.name, entry)
      continue
    }
    // A settled object cannot outvote an unsettled one for the same context:
    // the run has not decided what that job did yet.
    if (current.result === PENDING || entry.result === PENDING) {
      perName.set(entry.name, { ...current, result: PENDING })
      continue
    }
    perName.set(entry.name, newest(current, entry))
  }
  const needs = {}
  for (const [key, perName] of perKey) {
    let result
    for (const entry of perName.values()) {
      if (result === undefined) result = entry.result
      else result = result === PENDING || entry.result === PENDING ? PENDING : worse(result, entry.result)
    }
    needs[key] = { result }
  }
  return needs
}

/** The required contexts whose evidence is unsettled. The publisher creates no
 *  check run while this is non-empty: an unsettled context is not a verdict
 *  (#1273, shape 1). */
export function pendingRequired(needs, required = REQUIRED_JOBS) {
  const object = needs !== null && typeof needs === 'object' ? needs : {}
  return required.filter((name) => object[name]?.result === PENDING)
}

const PUBLISHED_CONCLUSIONS = new Set(Object.values(CHECK_CONCLUSIONS))

function completedAtOf(run) {
  const at = Date.parse(String(run?.completed_at ?? ''))
  return Number.isFinite(at) ? at : -1
}

/** #1828: one publication per (head, conclusion). `existing` is the head's
 *  published `ci-ok` runs, or null when that read failed; the newest completed
 *  conclusion stands. A different one is a new run that names its predecessor —
 *  there is no update path, so the plan never returns one. */
export function publicationPlan({ existing, conclusion } = {}) {
  if (!PUBLISHED_CONCLUSIONS.has(conclusion)) {
    throw new Error(`the conclusion must be success or failure, got ${JSON.stringify(String(conclusion))}`)
  }
  if (existing === null) return { publish: true, reason: 'existing-unreadable', supersedes: null }
  const published = (Array.isArray(existing) ? existing : []).filter(
    (run) => run?.name === REQUIRED_CHECK && run?.status === CHECK_STATUS && PUBLISHED_CONCLUSIONS.has(run?.conclusion),
  )
  if (published.length === 0) return { publish: true, reason: 'first-publication', supersedes: null }
  const newest = published.reduce((left, right) => {
    const order = completedAtOf(left) - completedAtOf(right)
    if (order !== 0) return order > 0 ? left : right
    return Number(left?.id ?? 0) > Number(right?.id ?? 0) ? left : right
  })
  if (newest.conclusion === conclusion) return { publish: false, reason: 'conclusion-unchanged', supersedes: null }
  return { publish: true, reason: 'conclusion-changed', supersedes: Number.isSafeInteger(newest.id) && newest.id > 0 ? newest.id : null }
}

/** #1828 (the suite half): the required context as a commit status.
 *
 *  A check run belongs to a check suite. On `#1818` `2a54a47e` the head carried a
 *  `ci-ok` run reporting `completed/success` inside suite `131296016912`, whose
 *  own `updated_at=14:58:44Z` preceded the run's `started_at=15:22:04Z`; merge
 *  evaluation answered `"ci-ok" is expected` for the next 46 minutes, four
 *  presses and an armed auto-merge. A commit status is keyed by `(sha,
 *  context)` and read from the combined status, which has no suite to be left
 *  behind, so the second channel is what makes a settled verdict on an unchanged
 *  head satisfiable again.
 *
 *  The context is the required check's own name: branch protection resolves the
 *  required set against statuses and check runs alike, and a different context
 *  would gate nothing. */
export const STATUS_CONTEXT = REQUIRED_CHECK

/** The status API's vocabulary for the two verdicts. A conclusion the gate can
 *  reach — and the status API cannot express — is refused rather than mapped
 *  onto a neighbouring state. */
const STATUS_STATES = Object.freeze({ success: 'success', failure: 'failure' })

/** The status API caps `description` at 140 characters; a longer title is cut,
 *  never rejected, so a verbose refusal still publishes the context. */
const STATUS_DESCRIPTION_LIMIT = 140

/** #1828: the commit status body for one verdict. It carries the same statement
 *  the check run does — the state, the required context and, when the argument is
 *  a URL, the run it was judged from — and no file, no job object and no policy
 *  text: a status has room for a sentence, and the run it links to carries the
 *  rest. */
export function statusPayload({ headSha, conclusion, title, runUrl }) {
  if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha)) {
    throw new Error('the commit status needs the judged head sha as a 40-character lowercase hex sha')
  }
  const state = STATUS_STATES[conclusion]
  if (state === undefined) {
    throw new Error(`the conclusion must be success or failure, got ${JSON.stringify(String(conclusion))}`)
  }
  const source = typeof runUrl === 'string' && RUN_URL.test(runUrl) ? runUrl : undefined
  const description = typeof title === 'string' && title !== '' ? title.slice(0, STATUS_DESCRIPTION_LIMIT) : undefined
  return {
    state,
    context: STATUS_CONTEXT,
    ...(description === undefined ? {} : { description }),
    ...(source === undefined ? {} : { target_url: source }),
  }
}

/** #1828: one status per (head, conclusion), the same contract `publicationPlan`
 *  enforces for the check run and for the same reason — one tip carries one
 *  conclusion. `existing` is the head's newest status for this context: a status
 *  object, `undefined` when the read worked and the head carries none, or `null`
 *  when the read itself failed.
 *
 *  An unreadable read publishes. Skipping would be the aggregate reading
 *  `missing` for a head whose verdict was in fact computed, and a status POST is
 *  append-only: the worst case is a second identical entry, never a retraction of
 *  one that already stood. */
export function statusPlan({ existing, conclusion } = {}) {
  if (STATUS_STATES[conclusion] === undefined) {
    throw new Error(`the conclusion must be success or failure, got ${JSON.stringify(String(conclusion))}`)
  }
  if (existing === null) return { publish: true, reason: 'existing-unreadable' }
  const standing = existing?.state
  if (standing === undefined) return { publish: true, reason: 'first-publication' }
  if (standing === STATUS_STATES[conclusion]) return { publish: false, reason: 'conclusion-unchanged' }
  return { publish: true, reason: 'conclusion-changed' }
}

/** #1828: the payload is copied with `supersedes: <id>` appended to its output. */
export function withSupersedes(payload, supersedes) {
  if (supersedes === null || supersedes === undefined) return payload
  if (!Number.isSafeInteger(supersedes) || supersedes <= 0) throw new Error('a supersedes link needs a positive integer run id')
  return { ...payload, output: { ...payload.output, summary: `${String(payload.output?.summary ?? '')}\nsupersedes: ${String(supersedes)}` } }
}

/**
 * The verdict itself: the base branch's required list over the finished run's
 * job results, with the base branch's classifier deciding whether a skipped
 * job was inapplicable or simply never ran.
 */
/**
 * The accepted-change lines a workflow comparison contributes to the run log
 * (#1764). A comparator allowance is not a problem and must never change the
 * verdict, so it is written to the log and nowhere else: a reader can see which
 * action pin bumps the gate let through without that text entering the check
 * run's title or summary. Split out as a pure function so the logging shape is
 * testable without an API stub.
 */
export function acceptedLines(comparison) {
  const accepted = comparison?.accepted
  if (!Array.isArray(accepted)) return []
  return accepted.map((line) => `ci-ok: ${String(line)}`)
}

export function verdict(input) {
  const required = input.required ?? REQUIRED_JOBS
  const jobs = Array.isArray(input.jobs) ? input.jobs : []
  const seen = conclusionsSeen(jobs, required)
  const needs = needsFromJobs(jobs, required)
  const { lines, problems } = evaluate(needs, {
    required,
    skippable: SKIPPABLE_ON,
    skipWhen: SKIP_WHEN,
    eventName: typeof input.eventName === 'string' ? input.eventName : '',
    changes: input.changes ?? {},
  })
  return { needs, lines, problems, ok: problems.length === 0, seen }
}

/** The base shas a `pull_request` run says it was measured against. A run that
 *  names none, or more than one, cannot be ranged and is a finding of its own. */
export function baseShas(run) {
  const pulls = Array.isArray(run?.pull_requests) ? run.pull_requests : []
  const shas = new Set()
  for (const pull of pulls) {
    const sha = pull?.base?.sha
    if (typeof sha === 'string' && sha !== '') shas.add(sha)
  }
  return [...shas]
}

/** A `pull_request` run whose payload no longer names exactly one base.
 *  GitHub produces that shape when the pull request merges while its run is in
 *  flight: the run then reports an empty `pull_requests` array, and the base it
 *  was measured against is gone from the payload rather than from the diff. */
export function lostItsBase(run) {
  return run !== null && typeof run === 'object' && run.event === 'pull_request' && baseShas(run).length !== 1
}

/** The merged pull request a candidate describes, or `null` when the candidate
 *  is not one. A closed pull request that was not merged answers `null` on
 *  purpose: its head still had a merge candidate when the run started. */
export function mergedPullRequestOf(candidate) {
  if (candidate === null || typeof candidate !== 'object') return null
  if (typeof candidate.merged_at !== 'string' || candidate.merged_at === '') return null
  const number = Number.isSafeInteger(candidate.number) && candidate.number > 0 ? candidate.number : null
  return { number, mergedAt: candidate.merged_at }
}

/** The reasons a finished run publishes no verdict. Only two of them are not
 *  findings: a run the platform cancelled, and a pull request run whose pull
 *  request merged away before the verdict was computed. */
export const SKIP_REASONS = Object.freeze({
  superseded: 'superseded',
  merged: 'pull-request-merged',
  notARun: 'not-a-run',
})

/**
 * Why this finished run must publish no verdict, or `null` when it must be
 * judged. `mergedCandidate` is the pull request the caller looked up for the
 * head; it is consulted only for the shape that lost its own base, so a run
 * that can still be ranged is always judged — and a lost base with no merged
 * pull request behind it stays a red, because an unreadable base is a finding.
 */
export function skipReason(run, mergedCandidate = null) {
  if (run === null || typeof run !== 'object') return SKIP_REASONS.notARun
  if (run.conclusion === 'cancelled') return SKIP_REASONS.superseded
  if (lostItsBase(run) && mergedPullRequestOf(mergedCandidate) !== null) return SKIP_REASONS.merged
  return null
}

/** The log line's explanation, one branch per reason, so a reader can tell a
 *  skip from a failure and which branch of the decision fired. */
export function skipDetail(run, reason, mergedCandidate = null) {
  if (reason === SKIP_REASONS.superseded) {
    return `concluded ${String(run?.conclusion)}; a newer run for this head supersedes it`
  }
  if (reason === SKIP_REASONS.merged) {
    const merged = mergedPullRequestOf(mergedCandidate)
    const number = merged === null || merged.number === null ? 'unknown number' : `#${String(merged.number)}`
    return `pull request ${number} merged at ${String(merged?.mergedAt)} while the run was in flight; no merge candidate is left to judge`
  }
  return 'the trigger is not a finished run'
}

/** Whether a finished run publishes a verdict at all: a superseded run is
 *  replaced by a newer one for the same head, and a pull request that merged
 *  mid-run has no candidate left to judge (#1117). Everything else is judged. */
export function shouldPublish(run, mergedCandidate = null) {
  return skipReason(run, mergedCandidate) === null
}

/** The check run body: a reader sees the same lines the in-run job used to log.
 *  Every field is either a literal from this module, a validated number, or a
 *  string the evaluator formatted from the API's job results — no file read
 *  reaches the request. */
const RUN_STARTED_AT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/

export function checkRunPayload({ headSha, result, runId, runUrl, runStartedAt, judgedBase, required = REQUIRED_JOBS, policy }) {
  if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha)) {
    throw new Error('the check run needs the judged head as a 40-character lowercase hex sha')
  }
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    throw new Error('the check run needs the judged run id as a positive integer')
  }
  // Security finding on #1344 (comment 7251231628): the verdict must carry when the
  // run it judged started. GitHub stamps the check run's `started_at` when the
  // publisher creates it, so a re-published verdict on an old run is re-dated; the
  // judged run start is evidence that cannot be re-dated by republishing.
  if (typeof runStartedAt !== 'string' || !RUN_STARTED_AT.test(runStartedAt)) {
    throw new Error('the check run needs the judged run start (run_started_at) as an ISO-8601 UTC instant')
  }
  // Security finding on #1344: a timestamp alone can be honest on a dishonest
  // tree. The verdict also carries the base it was judged against, so the
  // freshness rule can ask whether that base contains the gate change.
  if (typeof judgedBase !== 'string' || !/^[0-9a-f]{40}$/.test(judgedBase)) {
    throw new Error('the check run needs the judged base as a 40-character lowercase hex sha')
  }
  if (policy !== undefined) {
    if (typeof policy?.text !== 'string' || !/^policy: required=[0-9a-f]{12} gate=[0-9a-f]{40}$/.test(policy.text)) {
      throw new Error('a policy identity must carry a well-formed policy line')
    }
  }
  const title = result.ok
    ? `every required job passed (${String(required.length)} required)`
    : `${String(result.problems.length)} required job(s) did not pass`
  const source = typeof runUrl === 'string' && RUN_URL.test(runUrl) ? runUrl : undefined
  const seen = Array.isArray(result.seen) ? result.seen : []
  // #1273: a reader must be able to tell "two conclusions" from "no
  // conclusions" by reading the check run, so every object seen for a required
  // context is listed with the four fields the API answered.
  const seenLines = required.map((name) => {
    const entries = seen.filter((entry) => entry.key === name)
    if (entries.length === 0) return `- ${name}: no job object seen (missing)`
    return entries
      .map((entry) => {
        const id = entry.id === null ? 'unknown' : String(entry.id)
        const at = entry.completedAt === '' ? '' : ` completed ${entry.completedAt}`
        return `- ${name}: job ${id} ${entry.status}/${entry.conclusion}${at}`
      })
      .join('\n')
  })
  const summary = [
    `Verdict computed from the default branch's copy of the gate, not from the pull request's \`ci.yml\` (run #${String(runId)}${source === undefined ? '' : `, ${source}`}).`,
    `Judged run #${String(runId)} started ${runStartedAt}.`,
    `Judged base ${judgedBase}.`,
    '',
    // #1116: the policy this verdict was computed under, so a later required-set
    // change is visible as a hash mismatch rather than inferred from a title.
    ...(policy === undefined ? [] : [policy.text, '']),
    '```',
    ...result.lines,
    ...result.problems,
    '```',
    '',
    'Conclusions seen for each required context (id, status, conclusion, completed_at); the newest settled one decides:',
    ...seenLines,
  ].join('\n')
  return {
    name: REQUIRED_CHECK,
    head_sha: headSha,
    status: CHECK_STATUS,
    conclusion: result.ok ? CHECK_CONCLUSIONS.pass : CHECK_CONCLUSIONS.fail,
    // The judged run's own start, not the moment the verdict is published.
    started_at: runStartedAt,
    output: { title, summary },
  }
}
