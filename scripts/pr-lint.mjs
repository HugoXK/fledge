#!/usr/bin/env node
// Validate a pull request's body, changelog/docs obligations and risk label.
//
//   GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/pr-lint.mjs --pr 12
//
// Runs on pull_request, pull_request_review and merge_group.

import { appendFileSync, readFileSync } from 'node:fs'
import { mechanicalRelease } from './lib/mechanical-release.mjs'
import { checkBody, isDependabotBump, proseOnly } from './lib/pr-body.mjs'
import { incompleteList, paginate } from './lib/review-gate.mjs'
import { bundleMismatch, parseBundle, parseClosingRefs } from './lib/pr-bundle.mjs'
import { judgeIssue } from './lib/issue-gate.mjs'
import { bodyHashes } from './lib/issue-body-hash.mjs'
import { loadRules, tierForChanges } from './lib/risk.mjs'

const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
const REPO = process.env.GITHUB_REPOSITORY ?? ''
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const EVENT = process.env.GITHUB_EVENT_PATH ?? ''
const LOCAL_POLICY = JSON.parse(readFileSync('.github/agent/review-policy.json', 'utf8'))

function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index === -1) return fallback
  return process.argv[index + 1] ?? fallback
}

function event() {
  if (EVENT === '') return {}
  try {
    return JSON.parse(readFileSync(EVENT, 'utf8'))
  } catch {
    return {}
  }
}

const ev = event()
const prNumber = Number(
  arg('--pr', ev.pull_request?.number ?? /pr-(\d+)-/.exec(ev.merge_group?.head_ref ?? '')?.[1] ?? /refs\/pull\/(\d+)\//.exec(process.env.GITHUB_REF ?? '')?.[1] ?? '0'),
)

if (TOKEN === '') fail('GITHUB_TOKEN is not set')
if (REPO === '') fail('GITHUB_REPOSITORY is not set')
if (!Number.isInteger(prNumber) || prNumber <= 0) fail('cannot determine the pull request number')

function fail(message) {
  console.error(`pr-lint: FAIL — ${message}`)
  if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, 'pr-lint: FAIL — see the job log.\n')
  }
  process.exit(1)
}

// The shared gate needs the same two reads this file already performs, but with
// the response's `link` header (a verdict list can span pages) and one that is
// allowed to fail (a tree that cannot be read is a note, never a refusal).
const gateApi = {
  base: API.replace(/\/$/, ''),
  async getJson(url) {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'fledge-issue-gate' },
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) throw new Error(`GitHub ${String(response.status)} for ${url}`)
    return { value: await response.json(), link: response.headers.get('link') }
  },
  async tryJson(url) {
    try {
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'fledge-issue-gate' },
        signal: AbortSignal.timeout(20_000),
      })
      if (!response.ok) return null
      return await response.json()
    } catch {
      return null
    }
  },
}

async function api(path) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'fledge-pr-lint',
    },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`GitHub ${response.status} ${path}: ${text.slice(0, 200)}`)
  }
  return response.json()
}

async function loadPolicy(baseRef) {
  if (EVENT === '') return LOCAL_POLICY
  const ref = String(baseRef ?? 'main').replace(/^refs\/heads\//, '')
  try {
    const file = await api(`/repos/${REPO}/contents/.github/agent/review-policy.json?ref=${encodeURIComponent(ref)}`)
    if (file.encoding !== 'base64' || typeof file.content !== 'string') throw new Error('unexpected policy response')
    return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
  } catch (error) {
    fail(`cannot read the review policy from ${ref}: ${error.message}`)
  }
}

const pr = await api(`/repos/${REPO}/pulls/${prNumber}`).catch((error) => fail(error.message))
const POLICY = await loadPolicy(String(pr.base?.ref ?? 'main'))

// #862: every rule below reads the changed-file list — the docs group, the
// changelog obligation, the size line and the computed tier — so a fixed page cap
// judges a prefix of a large pull request. The reader is the gate's own
// `paginate`: it keeps asking while a page comes back full, refuses at the
// absurdity guard, and the completeness check below proves the list whole against
// the count the pull request reports. One reader, so the two checks cannot drift.

const INVESTIGATE_PATH = /(^|\n)[ \t]*(No-issue|Investigates)[ \t]*:[ \t]*([^\n]*)/gi
// How a PR ties itself to an issue, without inventing a close: every `Fixes #N`
// closes a card (the set parser in `scripts/lib/pr-bundle.mjs` owns that
// reading), `Part of #N` and `Refs #N` say the PR is one slice of an epic and
// closes nothing, and `No-issue:`/`Investigates:` say there is no issue. GitHub
// reads `Fixes` itself at merge time, so nothing may infer a close from a
// tracking reference; `#\d+\b` keeps `Part of #544x` out.
const TRACKING_REF = /(^|\n)[ \t]*(?:Part of|Refs) #(\d+)\b/

// #1795: the shape is `No-issue: <reason>`; the reason is the whole point, so an
// empty one is refused. One non-whitespace character is a reason — the gate does
// not judge how good it is. The word is captured as written so a refusal quotes
// the author's line.
function readInvestigate(text) {
  const claims = []
  for (const match of text.matchAll(INVESTIGATE_PATH)) {
    const word = `${match[2] ?? ''}:`
    claims.push({
      word,
      line: `${match[2] ?? ''}:${match[3] ?? ''}`,
      reason: (match[3] ?? '').trim(),
    })
  }
  return { present: claims.some((claim) => claim.reason !== ''), empty: claims.filter((claim) => claim.reason === '') }
}

const DOCS_GROUPS = [
  { match: /^src\/(auth|users|email)\//, docs: ['docs/security.md'] },
  { match: /^src\/gateway\//, docs: ['docs/quota.md'] },
  { match: /^src\/jobs\//, docs: ['docs/quota.md', 'docs/api.md', 'docs/architecture.md'] },
  { match: /^src\/repos\//, docs: ['docs/api.md'] },
  { match: /^src\/(app\.ts|db\.ts|views\/)/, docs: ['docs/architecture.md'] },
  { match: /^bridge\//, docs: ['bridge/README.md'] },
  { match: /^(deploy\/|Dockerfile$|docker-compose\.yml$)/, docs: ['docs/deploy.md'] },
]

function covers(path, doc) {
  if (path === doc) return true
  return path.startsWith(doc.endsWith('/') ? doc : `${doc}/`)
}

// #862: completeness is judged before any rule reads the paths. A truncated list
// cannot tell whether the `Large-PR:` line is honest, whether the changed module
// owns a doc, or which tier the diff is, so reporting a body complaint against it
// would name the wrong problem: the pull request is refused for the list instead.
const files = await paginate(api, `/repos/${REPO}/pulls/${prNumber}/files`).catch((error) => fail(error.message))
const filesIncomplete = incompleteList('changed-file', files.length, pr.changed_files)
if (filesIncomplete !== '') fail(filesIncomplete)
const body = String(pr.body ?? '')
const paths = files.map((file) => file.filename)
// The mechanical daily minor release (#80) is keyed on identity, not on the file
// set: branch release/vX.Y.Z, title "release: vX.Y.Z" and every changed path
// inside the seven allowed paths. Only that shape skips the size rule and the risk
// label: a PR that merely touches the same files stays T3.
const mechanical = mechanicalRelease({ branch: pr.head?.ref, title: pr.title, files: paths })

const errors = checkBody(body, POLICY, String(pr.user?.login ?? ''))

// #1793: every reference rule reads the body through the one fence view in
// `pr-body.mjs`, so a quoted `Fixes #N`, `Refs #N` or `Large-PR:` is code for all
// of them, and a list continuation line is prose for all of them.
// #1805: the two declarations are reference rules like those, so they read
// `prose` too; read off the raw body, a quoted example satisfied the obligation.
const prose = proseOnly(body)

// #1854: the three declarations are markdown labels, so the word may sit behind
// a list marker, a block quote or one emphasis pair — `- Docs-not-needed:`,
// `**Docs-not-needed:**`, `> Docs-not-needed:`. Matching only at the left margin
// refused a body for the line it had already written. One reader builds all
// three, over the prose view only, so a declaration inside a fence or an
// indented block is still a quotation (#1805/#1294) and a refusal still quotes
// the spelling the body used.
const DECLARATION_WRAPPER = String.raw`(?:(?:[-*+]|\d{1,9}[.)])[ \t]+|>[ \t]?)?`
const declaration = (word) =>
  new RegExp(String.raw`(^|\n)[ \t]*${DECLARATION_WRAPPER}(?:\*\*|__)?[ \t]*${word}[ \t]*(?:\*\*|__)?[ \t]*[:：][ \t]*(?:\*\*|__)?`, 'i')
const CHANGELOG_NOT_NEEDED = declaration('Changelog-not-needed')
const DOCS_NOT_NEEDED = declaration('Docs-not-needed')
const LARGE_PR = declaration('Large-PR')

const closing = parseClosingRefs(body)
const bundle = parseBundle(body)
const investigate = readInvestigate(prose)
for (const claim of investigate.empty) {
  errors.push(`the ${JSON.stringify(claim.word)} line needs a reason after the colon: ${JSON.stringify(claim.line)}`)
}
const trackingRef = TRACKING_REF.exec(prose)
errors.push(...closing.errors)
// `Fixes` wins when both are present: the PR closes something and also belongs
// to an epic, so the reader is told what it closes, not that it closes nothing.
const trackingNote = !closing.present && trackingRef !== null ? `; tracks #${trackingRef[2]}, closes nothing` : ''
// A generated dependency bump names no issue, and the pair that exempts it from
// the body rules (author login plus the `Bumps ` first line, #982) exempts it
// from the reference too. Every later rule — changelog, docs, size, tier — still
// sees the paths, so a bump is judged there like any other pull request.
if (!isDependabotBump(body, pr.user?.login) && !investigate.present && !closing.present && trackingRef === null) {
  errors.push('the PR body needs "Fixes #N", "Part of #N", "Refs #N", "No-issue:" or "Investigates:"')
}

// A bundle is the one shape that closes more than one card, so it is judged
// before anything reads the diff: the sets must agree, every card must carry a
// live PASS at its own body, all of them must sit in one area, and no other open
// pull request may bundle one of the same cards. The inventory is exactly one
// request and is paid only by a body that carries the header; a 1:1 PR pays
// nothing and cannot be blocked by another pull request's bundle.
if (!bundle.present && closing.refs.length > 1) {
  // The hole this replaces: the first `Fixes` match was the whole reading, so a
  // body closing several cards named none of them and the gate never noticed.
  errors.push(`a ${String(closing.refs.length)}-card bundle needs a "Bundle:" line: ${closing.refs.map((ref) => `#${String(ref)}`).join(', ')}`)
}
if (bundle.present) {
  errors.push(...bundle.errors)
  if (bundle.errors.length === 0) {
    const mismatch = bundleMismatch(bundle.refs, closing.refs)
    if (mismatch !== null) errors.push(mismatch)
    const areas = new Set()
    for (const ref of bundle.refs) {
      let decision
      try {
        decision = await judgeIssue({
          api: gateApi,
          repo: REPO,
          issueNumber: ref,
          hash: bodyHashes,
          policyPath: '.github/agent/review-policy.json',
        })
      } catch (error) {
        errors.push(`#${String(ref)} in the bundle could not be judged: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (decision.exitCode !== 0) errors.push(`#${String(ref)} in the bundle: ${decision.machineLine}`)
      // #1786: the one-area rule is only as strong as the labels it can see. A
      // card with no `area:` label contributed nothing to the Set, so "one area:ci
      // card plus one card with no area" — and two cards with no area at all —
      // both read as one area and passed. A card that states no area cannot join
      // a one-area bundle, so it is refused by name.
      const cardAreas = decision.labels.filter((label) => label.startsWith('area:'))
      if (cardAreas.length === 0) {
        errors.push(`#${String(ref)} in the bundle carries no "area:" label, so the one-area rule cannot be checked`)
      }
      for (const label of cardAreas) areas.add(label)
    }
    if (areas.size > 1) errors.push(`a bundle closes cards from one area; this one mixes ${[...areas].sort().join(' and ')}`)
    if (bundle.refs.length > 0 && bundle.refs.length <= 6) {
      // One page, and a full page proves nothing: `paginate` throws rather than
      // returning a prefix, so the refusal is the same fact said in the bundle's
      // own words — a flood is a reason to stop, not to guess.
      let open
      try {
        open = await paginate(api, `/repos/${REPO}/pulls?state=open`, 1)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!message.includes('still full')) fail(message)
        fail('bundle-inventory-truncated: 100 open pull requests; a one-page inventory cannot prove uniqueness')
      }
      for (const other of open) {
        if (Number(other?.number) === prNumber) continue
        const otherBundle = parseBundle(String(other?.body ?? ''))
        // #1788: `parseBundle` answers with an empty ref list on most malformed
        // shapes, so reading `refs` alone made a PR whose bundle could not be read
        // look like a PR that declared nothing — and a second PR could bundle the
        // same card. The first PR's own red is no protection: editing the body
        // makes it readable later, and by then two open PRs claim the card. An
        // unreadable bundle is a claim this check cannot inventory, so it refuses
        // and names the PR whose body has to be fixed first.
        if (otherBundle.present && otherBundle.errors.length > 0) {
          errors.push(
            `#${String(other.number)} already declares a bundle that cannot be read (${String(otherBundle.errors[0])}); fix it before bundling the same cards`,
          )
          continue
        }
        const shared = otherBundle.refs.filter((ref) => bundle.refs.includes(ref))
        if (shared.length > 0) {
          errors.push(`#${String(other.number)} already bundles ${shared.map((ref) => `#${String(ref)}`).join(', ')}; a card closes in one open bundle`)
        }
      }
    }
  }
}

const fragmentAdded = files.some((file) => file.status === 'added' && /^changelog\.d\/[^/]+\.(added|changed|deprecated|removed|fixed|security)\.md$/.test(file.filename))
if (!mechanical.mechanical && paths.some((path) => path.startsWith('src/')) && !fragmentAdded && !CHANGELOG_NOT_NEEDED.test(prose)) {
  errors.push('a src/ change needs a changelog.d fragment or "Changelog-not-needed:"')
}

for (const group of mechanical.mechanical ? [] : DOCS_GROUPS) {
  if (!paths.some((path) => group.match.test(path))) continue
  if (group.docs.some((doc) => paths.some((path) => covers(path, doc)))) continue
  if (DOCS_NOT_NEEDED.test(prose)) continue
  errors.push(`the changed module owns ${group.docs.join(' or ')}; update it or add "Docs-not-needed:"`)
}

// One size rule, no warning: over 20 files or over 800 changed lines the body
// must carry a `Large-PR:` line, which makes the size visible where the reviewer
// reads it without capping it. The counts come from the pull request API rather
// than `git diff --stat`, so a rebase cannot change the number silently, and
// deletions count. `>` not `>=`.
const changedFiles = Number(pr.changed_files ?? files.length)
const changedLines = Number(pr.additions ?? 0) + Number(pr.deletions ?? 0)
if (!mechanical.mechanical && (changedFiles > 20 || changedLines > 800) && !LARGE_PR.test(prose)) {
  errors.push(`a PR over 20 files or 800 changed lines needs a "Large-PR:" line (${String(changedFiles)} files, ${String(changedLines)} changed lines)`)
}

const rules = loadRules()
const computed = mechanical.mechanical ? 'T0' : tierForChanges(files.map((file) => ({ path: file.filename, patch: file.patch })), rules).tier
const labels = (pr.labels ?? []).map((label) => label.name)
// #1575: the tier is computed from the diff and the `risk:` label is the
// controller's advisory mirror, so a disagreement is reported as a warning and
// never changes the exit code. The pull request's author cannot rewrite that
// label, so failing on it would hold the pull request red for someone else's
// write. With no label, or a matching one, there is nothing to report.
const warnings = []
for (const label of labels.filter((name) => /^risk:T[0-3]$/.test(name))) {
  if (label !== `risk:${computed}`) warnings.push(`label ${label} does not match the computed tier risk:${computed}`)
}

function warningLine(warning) {
  return `pr-lint: warning — ${warning}; the label is advisory, the diff decides the tier`
}

function reportWarnings() {
  for (const warning of warnings) console.log(warningLine(warning))
}

// #1575 F1: a warning that lives only in the job log is invisible to a maintainer
// reading the checks page, and this warning exists to be seen. The step summary is
// where the FAIL line already goes, so the mirror is reported beside it — and on
// the green path too, since a stale label never turns the pull request red.
// #1578 Security (CodeQL alert 217): the label is untrusted input from the
// pull-request API and the summary is a file write, so this line is a constant and
// never carries it; `reportWarnings()` keeps the label name in the job log.
const WARNING_SUMMARY = 'pr-lint: warning — a `risk:` label does not match the computed tier; the label is advisory and the diff decides the tier. The job log names the label.'
function summarizeWarnings() {
  if (warnings.length === 0 || process.env.GITHUB_STEP_SUMMARY === undefined) return
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${WARNING_SUMMARY}\n`)
}

if (errors.length > 0) {
  console.error(`pr-lint: FAIL (#${prNumber})`)
  for (const error of errors) console.error(`- ${error}`)
  reportWarnings()
  if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `pr-lint: FAIL (#${prNumber}) — ${errors.length} error(s); see the job log.\n`)
  }
  summarizeWarnings()
  process.exit(1)
}

if (mechanical.mechanical) console.log(`pr-lint: ok (#${prNumber}, mechanical release v${mechanical.version}, ${paths.length} files${trackingNote})`)
else console.log(`pr-lint: ok (#${prNumber}, ${computed}, ${paths.length} files${trackingNote})`)
reportWarnings()
summarizeWarnings()
