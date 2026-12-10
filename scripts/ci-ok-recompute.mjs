#!/usr/bin/env node
// #1769: recompute one head's `ci-ok` verdict on a maintainer's request.
//
// A red `ci-ok` computed under the current policy is never re-examined: the
// publisher runs only when a CI run completes, so a rerun that did not happen —
// or one whose publisher verdict predates it — leaves the head red until a new
// commit, which voids every review PASS and every approval row bound to that sha.
//
//   GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo CI_OK_HEAD=<sha> \
//     CI_OK_ACTOR=<login> CI_OK_REPOSITORY_OWNER=<login> CI_OK_DISPATCH_RUN_ID=<id> \
//     node base/scripts/ci-ok-recompute.mjs --repo .
//
// The job runs from a `workflow_dispatch` run of `ci-ok-publish.yml`, so this
// file is the default branch's copy and the head is data, never a tree that
// executes. Every fact about the head is read from the API; the verdict itself is
// produced by `scripts/ci-ok-run.mjs` from the default branch, exactly as the
// `workflow_run` path produces it, and published as a new check run — the old one
// is never edited or deleted.
//
// Three refusals, each one line: a fork's head, a head whose CI run has not
// completed, and a head that is not an open pull request's tip. A fourth gate
// reads the actor: the Owner passes, anyone else needs a readable `admin`,
// `maintain` or `write` permission, and an unreadable permission refuses.

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { REQUIRED_JOBS } from './ci-ok.mjs'
import { policyIdentity, refreshDecision } from './lib/ci-ok-refresh.mjs'
import { actorRefusal, headRefusal, runTarget } from './lib/ci-ok-dispatch.mjs'

const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const REPO = process.env.GITHUB_REPOSITORY ?? ''
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const DRY_RUN = process.argv.includes('--dry-run')
const HEAD = process.env.CI_OK_HEAD ?? ''
const ACTOR = process.env.CI_OK_ACTOR ?? ''
const OWNER = process.env.CI_OK_REPOSITORY_OWNER ?? ''
const DISPATCH_RUN_ID = process.env.CI_OK_DISPATCH_RUN_ID ?? ''
const MAX_PAGES = 10

const CHECKOUT = (() => {
  const index = process.argv.indexOf('--repo')
  return index === -1 || process.argv[index + 1] === undefined ? '.' : process.argv[index + 1]
})()

// The gate checkout: `ci-ok-publish.yml` checks the default branch out beside the
// data under test, as its `workflow_run` job does, so the policy identity names
// the evaluator that actually decides rather than the head's copy.
const GATE = join(CHECKOUT, 'base')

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
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`GitHub ${String(response.status)} ${path}: ${text.slice(0, 200)}`)
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`GitHub ${String(response.status)} ${path} returned non-JSON`)
  }
}

function gateBlob() {
  const result = spawnSync('git', ['-C', GATE, 'rev-parse', 'HEAD:scripts/ci-ok.mjs'], { encoding: 'utf8' })
  const sha = (result.stdout ?? '').trim()
  return result.status === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : ''
}

// A permission this token cannot read is `unreadable`, never a pass: the owner
// path above it needs no read at all, so the manual entry stays reachable.
async function permissionOf(actor) {
  try {
    const body = await api(`/repos/${REPO}/collaborators/${encodeURIComponent(actor)}/permission`)
    return typeof body?.permission === 'string' ? body.permission : ''
  } catch (error) {
    console.log(`ci-ok-recompute: the permission of ${actor} cannot be read (${(error instanceof Error ? error.message : String(error)).slice(0, 160)}); refusing`)
    return ''
  }
}

async function pullsAt(head) {
  const body = await api(`/repos/${REPO}/commits/${head}/pulls?per_page=100`)
  return Array.isArray(body) ? body : []
}

async function runsAt(head) {
  const runs = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = await api(`/repos/${REPO}/actions/runs?head_sha=${head}&per_page=100&page=${String(page)}`)
    const batch = Array.isArray(body?.workflow_runs) ? body.workflow_runs : []
    runs.push(...batch)
    if (batch.length < 100) break
  }
  return runs
}

async function checksAt(head) {
  const body = await api(`/repos/${REPO}/commits/${head}/check-runs?check_name=ci-ok&filter=all&per_page=100`)
  return Array.isArray(body?.check_runs) ? body.check_runs : []
}

// A publisher run this dispatch did not start is the verdict in flight: the
// decision skips rather than race it. The dispatch's own run is excluded — a
// dispatch from the head's own branch would otherwise see itself and do nothing.
function publisherPending(runs) {
  return runs.some((run) => run?.path === '.github/workflows/ci-ok-publish.yml' && run?.status !== 'completed' && String(run?.id ?? '') !== DISPATCH_RUN_ID)
}

// The publisher, run from the gate checkout against the head's tree, so the
// recomputed verdict is computed by the same code that computes every other one.
function publish(runId) {
  const script = join(fileURLToPath(new URL('.', import.meta.url)), 'ci-ok-run.mjs')
  const result = spawnSync(process.execPath, [script, '--repo', CHECKOUT, '--run', String(runId)], {
    encoding: 'utf8',
    env: process.env,
  })
  if (result.stdout !== null && result.stdout !== '') process.stdout.write(result.stdout)
  if (result.stderr !== null && result.stderr !== '') process.stderr.write(result.stderr)
  if (result.status !== 0) fail(`the publisher exited ${String(result.status ?? 'null')} for run ${String(runId)}`)
}

async function main() {
  if (TOKEN === '') fail('GITHUB_TOKEN is empty, and the check run cannot be created without it')
  if (REPO === '') fail('GITHUB_REPOSITORY is empty')
  const isOwner = ACTOR !== '' && OWNER !== '' && ACTOR.toLowerCase() === OWNER.toLowerCase()
  const actorProblem = actorRefusal({ actor: ACTOR, owner: OWNER, permission: isOwner ? 'owner' : await permissionOf(ACTOR) })
  if (actorProblem !== null) fail(actorProblem)
  const headProblem = headRefusal({ head: HEAD, repository: REPO, pulls: await pullsAt(HEAD) })
  if (headProblem !== null) fail(headProblem)
  const runs = await runsAt(HEAD)
  const target = runTarget({ head: HEAD, runs })
  if ('refusal' in target) fail(target.refusal)
  if (target.superseded) {
    console.log(`ci-ok-recompute: the newest CI run at ${HEAD} was cancelled, so the verdict is computed from the newest run that judged it (run ${String(target.runId)})`)
  }
  const gateSha = gateBlob()
  if (gateSha === '') fail('the default branch checkout has no scripts/ci-ok.mjs blob, so the verdict cannot name its policy')
  const policy = policyIdentity({ required: REQUIRED_JOBS, gateSha })
  const decision = refreshDecision({
    headSha: HEAD,
    policy,
    checks: await checksAt(HEAD),
    ciCompleted: true,
    publisherPending: publisherPending(runs),
    recomputeRequested: true,
  })
  if (!decision.publish) {
    console.log(`ci-ok-recompute: skip ${decision.reason}: ${decision.detail}`)
    return
  }
  console.log(`ci-ok-recompute: ${decision.reason} for ${HEAD} under policy required=${policy.requiredHash} gate=${policy.gateSha}, from run ${String(target.runId)}`)
  if (DRY_RUN) {
    console.log('ci-ok-recompute: --dry-run, nothing published')
    return
  }
  publish(target.runId)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
