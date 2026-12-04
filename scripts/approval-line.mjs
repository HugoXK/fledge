// #1503: the `approval-line` check run. Wires the event, the API and the exit
// code; the decision itself lives in `lib/approval-line.mjs` and is pure.
//
// Everything it reads comes from the base ref or the API: the workflow checks the
// base commit out, so the policy and the tier rules on disk are the base copies.
// A pull request can therefore neither stub the matcher nor edit its own policy.
import { appendFileSync, readFileSync } from 'node:fs'

import { apiClient, pullRequestNumber, readEvent } from './lib/gate-env.mjs'
import { evaluateApprovalFromClient, relayIdentities } from './lib/approval-line.mjs'
import { tierForChanges } from './lib/risk.mjs'

const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const REPO = process.env.GITHUB_REPOSITORY ?? ''
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const EVENT = process.env.GITHUB_EVENT_PATH ?? ''
const MAX_PAGES = 20

function report(line) {
  if (line.startsWith('approval-line: PASS')) console.log(line)
  else console.error(line)
  if (process.env.GITHUB_STEP_SUMMARY !== undefined) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`)
}

function fail(code, message) {
  report(`approval-line: FAIL — ${code}: ${message}`)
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

const tier = tierForChanges(files).tier
const outcome = await evaluateApprovalFromClient({
  client: {
    readPull: async () => ({ body: pulled.body ?? null, headSha: pulled.head?.sha ?? '' }),
    listComments: async () => ({ items: comments, truncated }),
  },
  owner,
  repo: name,
  number: prNumber,
  headSha: pulled.head?.sha ?? '',
  tier,
  relay: relay.relay,
  prAuthor: pulled.user?.login ?? '',
})

if (outcome.ok) {
  const line = outcome.required ? `line: ${String(outcome.author)} at ${String(outcome.where)}` : 'the tier does not require an approval line'
  report(`approval-line: PASS — ${tier} (${line})`)
  process.exit(0)
}
fail(outcome.code, outcome.reason)
