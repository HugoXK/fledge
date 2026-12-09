#!/usr/bin/env node
// #1769: recompute the `ci-ok` verdict for one named head, on a maintainer's
// request.
//
//   GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo \
//     node scripts/ci-ok-recompute.mjs --head <40-hex> [--repo <base checkout>] [--dry-run]
//
// `scripts/lib/ci-ok-refresh.mjs` never re-examines a red verdict computed under
// the current policy: it answers `already-refreshed` for ever, which is what keeps
// its own red from republishing itself on every sweep. The gap is the head that
// cannot leave the red any other way. When the judged CI run was rerun and went
// green, or when the run cannot be rerun at all (`gh run rerun 47955201744
// --failed` answers `cannot be rerun; its workflow file may be broken`), the only
// escape is a new commit — and a new commit voids every review PASS and every
// Owner approval row bound to that sha.
//
// This is the one entry that answers that: `ci-ok-publish.yml`'s
// `workflow_dispatch`, with the head as its required input. It establishes the
// three facts a verdict needs before it publishes anything — the head is an open
// pull request's tip, the pull request is not from a fork, and a `CI` run for the
// head has completed — and then asks `refreshDecision` with
// `recomputeRequested: true`. The publication is `scripts/ci-ok-run.mjs`, spawned
// with the run id: the same evaluator as every other verdict, so this adds no
// second definition of green, creates a new check run, and rewrites no history.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

import { arg } from './lib/gate-env.mjs'
import { policyIdentity, refreshDecision } from './lib/ci-ok-refresh.mjs'
import { REQUIRED_JOBS } from './ci-ok.mjs'

const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const REPO = process.env.GITHUB_REPOSITORY ?? ''
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const DRY_RUN = process.argv.includes('--dry-run')
// The default branch's checkout. The gate that decides and the evaluator that
// publishes both come from there, never from the head the verdict is about.
const CHECKOUT = arg(process.argv, '--repo', '.') ?? '.'
const MAX_PAGES = 10
const SHA = /^[0-9a-f]{40}$/
const CI_WORKFLOW_PATH = '.github/workflows/ci.yml'
// While a publisher run of this file is queued for the head, its verdict is
// imminent and a second one would be a shadow of it. The dispatch's own run is
// counted against the default branch's sha, not the head, so it never matches.
const PUBLISH_WORKFLOW_PATH = '.github/workflows/ci-ok-publish.yml'

function fail(message) {
  console.error(`ci-ok-recompute: ${message}`)
  process.exit(1)
}

async function api(path) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'fledge-ci-ok-recompute',
    },
  })
  if (!response.ok) throw new Error(`${path} answered ${String(response.status)}`)
  return response.json()
}

function gateBlob() {
  const result = spawnSync('git', ['-C', CHECKOUT, 'rev-parse', `HEAD:scripts/ci-ok.mjs`], { encoding: 'utf8' })
  const sha = (result.stdout ?? '').trim()
  return result.status === 0 && SHA.test(sha) ? sha : ''
}

if (TOKEN === '') fail('GITHUB_TOKEN is empty, and no verdict can be published without it')
if (REPO === '') fail('GITHUB_REPOSITORY is empty')

const head = arg(process.argv, '--head', process.env.INPUT_HEAD)
if (typeof head !== 'string' || !SHA.test(head)) fail('--head must be a 40-character lowercase hex sha')

// Fact 1: the head is the tip of an open pull request. A verdict on a commit no
// pull request carries would be a check run nobody merges on.
const pulls = (await api(`/repos/${REPO}/commits/${head}/pulls`).catch((error) => fail(`cannot read the pull requests for ${head}: ${error.message}`))).filter(
  (pull) => pull?.state === 'open' && pull?.head?.sha === head,
)
if (pulls.length === 0) fail(`the head is not an open pull request tip, so there is nothing to merge on: ${head}`)

// Fact 2: the head is this repository's, not a fork's. A fork's run reads its own
// tree under its own policy, so a verdict computed here would claim a review this
// repository never gave.
const fork = pulls[0]?.head?.repo?.full_name
if (typeof fork === 'string' && fork.toLowerCase() !== REPO.toLowerCase()) {
  fail(`the head is a fork (${fork}); a fork carries its own workflow and its verdict cannot be this repository's`)
}

// #1782: the recompute must judge this head against the base its pull request
// will merge into. The judged CI run may be a push or a dispatch run at the same
// head, whose payload names no base, so the base is read here — from the pull
// request the head belongs to — and passed to the publisher. Without it the
// recomputed verdict would have no base-side gate comparison at all: a green
// that never applied the base's gate. A base that cannot be read is a refusal,
// not a fallback: publishing nothing is the fail-closed answer.
const baseSha = pulls[0]?.base?.sha
if (typeof baseSha !== 'string' || !SHA.test(baseSha)) {
  fail(`the open pull request at ${head} names no base sha, so the recompute cannot compare the gate with the base it will merge into; no verdict is published`)
}
const baseRef = pulls[0]?.base?.ref

// Fact 3: a CI run for the head has completed and is the newest one, judged by
// the workflow path rather than by `name:` — the name is the head's to change,
// which is #1108 hole 2, and a run that was rerun replaces its own cancelled
// attempt in this list.
const runs = []
for (let page = 1; page <= MAX_PAGES; page += 1) {
  const listed = await api(`/repos/${REPO}/actions/runs?head_sha=${head}&per_page=100&page=${String(page)}`).catch((error) => fail(`cannot list the workflow runs at ${head}: ${error.message}`))
  const batch = Array.isArray(listed?.workflow_runs) ? listed.workflow_runs : []
  runs.push(...batch)
  if (batch.length < 100) break
  if (page === MAX_PAGES) fail(`the runs at ${head} are longer than the pages read; refusing to guess which one decided`)
}
const judged = runs
  .filter((run) => run?.path === CI_WORKFLOW_PATH && run?.head_sha === head)
  .filter((run) => run?.status === 'completed' && run?.conclusion !== 'cancelled')
  .sort((a, b) => String(b.run_started_at ?? '').localeCompare(String(a.run_started_at ?? '')))[0]
if (judged === undefined) fail(`no completed CI run at ${head} that judged this head (a cancelled or still-running run decides nothing)`)

const gateSha = gateBlob()
if (gateSha === '') fail(`the checkout at ${CHECKOUT} has no scripts/ci-ok.mjs blob; the policy identity cannot be read`)
const policy = policyIdentity({ required: REQUIRED_JOBS, gateSha })

const checks = (
  await api(`/repos/${REPO}/commits/${head}/check-runs?check_name=ci-ok&filter=all&per_page=100`).catch((error) =>
    fail(`cannot read the ci-ok check runs at ${head}: ${error.message}`),
  )
)?.check_runs
const publisherPending = runs.some((run) => run?.path === PUBLISH_WORKFLOW_PATH && (run?.status === 'queued' || run?.status === 'in_progress'))
const decision = refreshDecision({ headSha: head, policy, checks, ciCompleted: true, publisherPending, recomputeRequested: true })
if (!decision.publish) {
  // The one silent exit 0, and it is honest: the verdict on the head is green
  // under the current policy, so a recomputation would only write a second copy
  // of the same conclusion.
  console.log(`ci-ok-recompute: noted ${decision.reason} — ${decision.detail}`)
  process.exit(0)
}

if (DRY_RUN) {
  console.log(`ci-ok-recompute: would publish a ${decision.reason} verdict for ${head} from run ${String(judged.id)}`)
  process.exit(0)
}

// The publisher is the default branch's `ci-ok-run.mjs`, not a second evaluator:
// it reads the run and its jobs, compares the workflow text with the base's, and
// creates the check run.
const published = spawnSync(process.execPath, [join(CHECKOUT, 'scripts/ci-ok-run.mjs'), '--repo', '.'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    CI_OK_RUN_ID: String(judged.id),
    GITHUB_REPOSITORY: REPO,
    CI_OK_RECOMPUTE: '1',
    CI_OK_JUDGED_BASE: baseSha,
    ...(typeof baseRef === 'string' && baseRef !== '' ? { CI_OK_JUDGED_REF: baseRef } : {}),
  },
})
console.log(`ci-ok-recompute: ${decision.reason} for ${head} from run ${String(judged.id)}; ci-ok-run exit ${String(published.status ?? 1)}`)
process.exit(published.status ?? 1)
