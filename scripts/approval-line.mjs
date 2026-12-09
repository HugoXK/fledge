// #1503: the `approval-line` check run. Wires the event, the API and the exit
// code; the decision itself lives in `lib/approval-line.mjs` and is pure.
//
// Everything it reads comes from the base ref or the API: the workflow checks the
// base commit out, so the policy and the tier rules on disk are the base copies.
// A pull request can therefore neither stub the matcher nor edit its own policy.
import { appendFileSync, readFileSync } from 'node:fs'

import { apiClient, pullRequestNumber, readEvent } from './lib/gate-env.mjs'
import { classifyChangedFiles, evaluateApprovalFromClient, relayIdentities, refusesUnattributedTip, resolveTipAuthor } from './lib/approval-line.mjs'

const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const REPO = process.env.GITHUB_REPOSITORY ?? ''
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const EVENT = process.env.GITHUB_EVENT_PATH ?? ''
const MAX_PAGES = 20

// The step summary carries a constant, never the refusal text: the detail can
// quote an API error message, and code-scanning read that as an http-to-file
// write (alert 214). `scripts/pr-lint.mjs` settled the same class the same way —
// a fixed sentence in the summary, the reason in the log.
const SUMMARY_PASS = 'approval-line: PASS\n'
const SUMMARY_FAIL = 'approval-line: FAIL — see the job log\n'

function report(line, ok) {
  if (ok) console.log(line)
  else console.error(line)
  if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, ok ? SUMMARY_PASS : SUMMARY_FAIL)
  }
}

function fail(code, message) {
  report(`approval-line: FAIL — ${code}: ${message}`, false)
  process.exit(1)
}

const event = readEvent(EVENT)
const prNumber = pullRequestNumber(event, undefined)
const api = apiClient({ token: TOKEN, base: API, userAgent: 'fledge-approval-line' })

if (TOKEN === '') fail('api-error', 'GITHUB_TOKEN is not set')
if (REPO === '') fail('api-error', 'GITHUB_REPOSITORY is not set')
if (!Number.isInteger(prNumber) || prNumber <= 0) fail('api-error', 'cannot determine the pull request number')

let policyText
try {
  policyText = readFileSync('.github/agent/review-policy.json', 'utf8')
} catch {
  fail('unreadable-policy', 'the base review policy is unreadable')
}
const relay = relayIdentities(policyText)
if (!relay.ok) fail(relay.code, relay.reason)
let policyDoc = {}
try {
  policyDoc = JSON.parse(policyText)
} catch {
  // relayIdentities already refused a policy that is not JSON; this keeps the
  // email fallback absent rather than inventing one.
}

const [owner, name] = REPO.split('/')
let pulled
let comments = []
let truncated = false
let files = []
try {
  pulled = await api(`/repos/${REPO}/pulls/${String(prNumber)}`)
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const batch = await api(`/repos/${REPO}/issues/${String(prNumber)}/comments?per_page=100&page=${String(page)}`)
    if (!Array.isArray(batch)) throw new Error('unexpected comment page')
    comments.push(
      ...batch.map((entry) => ({
        author: entry.user?.login ?? '',
        createdAt: entry.created_at,
        updatedAt: entry.updated_at,
        body: entry.body ?? '',
      })),
    )
    if (batch.length < 100) break
    if (page === MAX_PAGES) truncated = true
  }
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const batch = await api(`/repos/${REPO}/pulls/${String(prNumber)}/files?per_page=100&page=${String(page)}`)
    if (!Array.isArray(batch)) throw new Error('unexpected file page')
    files.push(...batch.map((entry) => ({ path: entry.filename, patch: entry.patch })))
    if (batch.length < 100) break
    if (page === MAX_PAGES) throw new Error('the changed-file list is longer than the pages read')
  }
} catch (error) {
  fail('api-error', error instanceof Error ? error.message : String(error))
}

const classified = classifyChangedFiles(files)
if (!classified.ok) fail(classified.code, classified.reason)
const tier = classified.tier

// The policy binds the approval to the tip commit's author, not to whoever
// opened the pull request: on this repository an owner can open a pull request
// whose tip a Dev authored. Read the commit the pull request names and fail
// closed if the read or the identity is missing.
const headSha = typeof pulled.head?.sha === 'string' ? pulled.head.sha : ''
if (headSha === '') fail('api-error', 'the pull request names no head commit')
let commit
try {
  commit = await api(`/repos/${REPO}/commits/${headSha}`)
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error)
  fail('api-error', `could not read the tip commit ${headSha}: ${detail}`)
}
// #1761: the instant in the approval line has to fit around the tip commit, so
// the check reads when that commit was made (`committer.date`, the moment the
// sha came into being). A commit without a date is evidence nobody can read.
const tipCommittedAt = typeof commit?.commit?.committer?.date === 'string' ? commit.commit.committer.date : ''
if (tipCommittedAt === '') fail('api-error', `the tip commit ${headSha} carries no committer date; refusing to date the approval`)
// Only a linked login or a curated author seat is an identity; every address is
// pusher-controlled, and the policy no longer carries a reviewer mailbox at all
// (#1555 B1, #1633).
const tipAuthor = resolveTipAuthor(commit, {
  requiredPass: policyDoc?.requiredPass,
  authors: policyDoc?.authors,
  writers: policyDoc?.writers,
})
// A T3 tip that matches none of those has no identity to compare against, so
// the check refuses rather than letting a reviewer approve work it wrote under
// a name nobody admitted (#1555 B1). Below T3 the tier requires no line at all,
// so an unattributed tip is not a refusal there (B2).
if (refusesUnattributedTip(tier, tipAuthor)) {
  fail('api-error', `the tip commit ${headSha} has no admitted author; refusing to guess who authored it`)
}

const outcome = await evaluateApprovalFromClient({
  client: {
    readPull: async () => ({ body: pulled.body ?? null, headSha }),
    listComments: async () => ({ items: comments, truncated }),
  },
  owner,
  repo: name,
  number: prNumber,
  headSha,
  tier,
  relay: relay.relay,
  tipAuthor,
  tipCommittedAt,
})

if (outcome.ok) {
  const line = outcome.required ? `line: ${String(outcome.author)} at ${String(outcome.where)}` : 'the tier does not require an approval line'
  report(`approval-line: PASS — ${tier} (${line})`, true)
  process.exit(0)
}
fail(outcome.code, outcome.reason)
