#!/usr/bin/env node
// Recompute an issue body's hash and compare it with the hash the newest
// `Issue-review:` verdict names, so `agent-ready` cannot be added on top of a
// PASS whose body no longer exists.
//
//   GITHUB_TOKEN=... node scripts/issue-gate.mjs --issue 76
//   node scripts/issue-gate.mjs --issue 76 --api-base http://127.0.0.1:1234   # fixtures
//
// The hash is sha256 over the whole decoded body, first 12 hex. Verdicts on the
// board name one of two forms: the raw body, or the body with trailing
// whitespace stripped. Both are honoured, and every line that matched prints
// ` (trimmed)` when the stripped form was the one — a card whose CHANGES was
// written over the trimmed body used to read as `no-pass`, which is a refused
// body looking unblocked. The one definition is `scripts/lib/issue-body-hash.mjs`;
// `scripts/issue-hash.mjs` is the tool a verdict writer records with, so the
// reading and writing sides cannot drift.
//
// A refusal prints the digest it computed when it has one: `no-pass` carries the
// live raw digest (#1845), the value the next PASS must spell, and a CHANGES at
// an older body is named in a note whoever wrote it while the exit code stays
// `no-pass` (#1842).
//
// One machine line on stdout, one exit code:
//
//   0  issue-gate: ok #<N> <hash>[ (trimmed)]
//   1  issue-gate: stale-pass #<N> passed=<hash> current=<hash>
//   2  issue-gate: no-pass #<N> <hash>
//   3  issue-gate: bad-passer #<N> <login>
//   4  issue-gate: changes #<N> <hash>[ (trimmed)]
//   5  issue-gate: corrupt-body #<N>
//   6  the gate could not run (arguments, policy, HTTP, no token)
//   7  issue-gate: hold #<N> <hash>[ (trimmed)]
//   8  issue-gate: stale-anchor #<N> <hash> ref=<path>:<line>[-<end>] found=<missing-path|last-line-<n>>
//   9  issue-gate: unreadable-verdict #<N> comment <id>
//  10  issue-gate: partial-verdicts #<N> pages=<n>
//
// `stale-anchor` is the second question the gate answers: a body can be the one
// a PASS named and still cite a `path:line` that does not exist at the sha the
// body names. It replaces `ok` and nothing else, exactly as `hold` does, so a
// card refused for a hash reason keeps that line and gains a note naming the
// stale citation instead: the person about to edit the body sees both facts in
// one run. The scan and the resolution are `scripts/lib/issue-anchor.mjs`.
//
// `hold` means approved but not claimable. It replaces `ok` and nothing else:
// a held card whose live verdict is CHANGES still prints `changes` (exit 4), a
// held card with no verdict still prints `no-pass` (exit 2), and a held card
// whose PASS names another body still prints `stale-pass` (exit 1).
//
// Exit 6 exists so a caller can tell "the card is blocked" apart from "the
// check broke"; folding them together would make an outage look like a verdict.
//
// Exit 9 exists because "unreadable" and "absent" are different facts: a line
// that starts `Issue-review:` but names another issue, a hash that is not a 12-
// to 64-digit lowercase hex token (#1842), or a missing slot, is refused and its
// comment id is printed, instead of being skipped while an older verdict
// answers. It only fires when that line is the newest claim — a readable verdict
// after it is the newer conclusion.
//
// Exit 10 is the page cap. The comment reader stops after 100 pages; if a
// `rel="next"` link is still in hand, the newest verdict may be past it, and the
// gate refuses rather than decide on a prefix. The line carries the page count.
//
// A verdict is a comment whose FIRST LINE, trimmed like the review gate trims
// it, is `Issue-review: (PASS|CHANGES) at issue #<N> body <hex>`, the hex token
// being 12 to 64 digits — a quoted line further down the body is not a verdict.
// Only `requiredPass` from .github/agent/review-policy.json may approve; the
// author of the body cannot.
//
// The known limit, stated rather than papered over: GitHub exposes no body-edit
// history, so a byte-for-byte revert back to the PASSed text is accepted again.
// The machine half covers every other case; the human rule — a material edit
// voids the approval — covers that window. This gate is not revert-proof.

import { judgeIssue } from './lib/issue-gate.mjs'
import { bodyHashes } from './lib/issue-body-hash.mjs'

const DEFAULT_API = 'https://api.github.com'

function arg(argv, name) {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}

function fail(message) {
  console.error(`issue-gate: ${message}`)
  process.exit(6)
}

const issueNumber = Number(arg(process.argv, '--issue'))
const apiBase = (arg(process.argv, '--api-base') ?? process.env.GITHUB_API_URL ?? DEFAULT_API).replace(/\/$/, '')
const policyPath = arg(process.argv, '--policy') ?? '.github/agent/review-policy.json'
const repo = arg(process.argv, '--repo') ?? process.env.GITHUB_REPOSITORY ?? ''
const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''

if (!Number.isInteger(issueNumber) || issueNumber <= 0) fail('--issue <number> is required')
if (!/^[^/]+\/[^/]+$/.test(repo)) fail('GITHUB_REPOSITORY or --repo owner/name is required')
if (apiBase === DEFAULT_API && token === '') fail('GITHUB_TOKEN is not set (pass --api-base for a fixture)')

function requestHeaders() {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'fledge-issue-gate' }
  if (token !== '') headers.authorization = `Bearer ${token}`
  return headers
}

async function getJson(url) {
  let response
  try {
    response = await fetch(url, { headers: requestHeaders(), signal: AbortSignal.timeout(15_000) })
  } catch (error) {
    fail(`cannot reach ${url}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) fail(`GitHub ${response.status} for ${url}`)
  const text = await response.text()
  try {
    return { value: JSON.parse(text), link: response.headers.get('link') }
  } catch {
    fail(`GitHub returned a body that is not JSON for ${url}`)
  }
}

async function tryJson(url) {
  try {
    const response = await fetch(url, { headers: requestHeaders(), signal: AbortSignal.timeout(15_000) })
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  }
}

// The decision is `scripts/lib/issue-gate.mjs`; this file is the arguments, one
// call and the three outputs. `reason` is returned for callers that need a
// sentence (`pr-lint`'s bundle refusal does) and is not printed here.
let decision
try {
  decision = await judgeIssue({ api: { base: apiBase, getJson, tryJson }, repo, issueNumber, hash: bodyHashes, policyPath })
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
for (const note of decision.notes) console.error(note)
console.log(decision.machineLine)
process.exit(decision.exitCode)
