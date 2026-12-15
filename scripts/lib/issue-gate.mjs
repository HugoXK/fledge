// The decision behind `scripts/issue-gate.mjs`, in one importable place.
//
// The CLI used to be top-level code whose last statement was `report(2, …)`, so
// importing it from `scripts/pr-lint.mjs` — which needs the same verdict per card
// to validate a `Bundle:` line — would have run the gate against whatever issue
// the importer had parsed. The decision moved here, the CLI kept its arguments
// and its three outputs, and both callers now ask the same function.
//
// `judgeIssue` never prints and never exits: it returns the exit code, the one
// machine line and the stderr sentence the CLI would have produced, plus the
// notes that ride beside them. An argument, policy or HTTP failure is thrown,
// because exit 6 means "the gate could not run" and a caller has to be able to
// tell that apart from a verdict.

import { readFileSync } from 'node:fs'
import { matchBodyForms, trimmedSuffix } from './issue-body-hash.mjs'
import { anchorsOf, lastLineOf, pinOf, resolvePath, staleFound } from './issue-anchor.mjs'

// The hash is read as a token and matched by `matchBodyForms`, which is the one
// place that knows a longer spelling is the same claim (#1809).
const VERDICT = /^Issue-review: (PASS|CHANGES) at issue #(\d+) body (\S+)$/
const MAX_PAGES = 100

function nextPage(link) {
  if (link === null || link === undefined) return null
  for (const part of link.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part)
    if (match !== null) return match[1]
  }
  return null
}

// #590: the hash proves the text, not the tree. One tree read per ref and one
// blob read per cited path, both cached, so a body citing one file twenty times
// costs one read. A tree that cannot be read, or comes back truncated, is a note
// and never a refusal: a network hiccup is not a defect in the card, and exit 6
// would turn an outage into a verdict.
async function anchorCheck({ api, repo, issueNumber, body }) {
  const anchors = anchorsOf(body)
  if (anchors.length === 0) return { notes: [], stale: null }
  const note = (message) => `issue-gate: note #${issueNumber} ${message}`
  const ref = pinOf(body)
  const treeCache = new Map()
  const contentCache = new Map()

  async function treeAt(target) {
    if (treeCache.has(target)) return treeCache.get(target)
    const value = await api.tryJson(`${api.base}/repos/${repo}/git/trees/${encodeURIComponent(target)}?recursive=1`)
    const paths = Array.isArray(value?.tree)
      ? value.tree.map((entry) => (entry?.type === 'blob' ? String(entry?.path ?? '') : '')).filter((path) => path !== '')
      : null
    const tree = paths === null ? null : { paths, truncated: value?.truncated === true }
    treeCache.set(target, tree)
    return tree
  }

  async function contentsAt(path, at) {
    const key = `${at}:${path}`
    if (contentCache.has(key)) return contentCache.get(key)
    const encoded = path.split('/').map((part) => encodeURIComponent(part)).join('/')
    const value = await api.tryJson(`${api.base}/repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(at)}`)
    const text = value?.encoding === 'base64' && typeof value?.content === 'string' ? Buffer.from(value.content, 'base64').toString('utf8') : null
    contentCache.set(key, text)
    return text
  }

  const tree = await treeAt(ref)
  if (tree === null) return { notes: [note(`could not read the tree at ${ref}; the citations were not judged`)], stale: null }
  if (tree.truncated) return { notes: [note(`the tree at ${ref} is truncated; the citations were not judged`)], stale: null }

  const notes = []
  let stale = null
  for (const anchor of anchors) {
    const resolved = resolvePath(anchor.path, tree.paths)
    if (resolved.kind === 'ambiguous') {
      notes.push(note(`ambiguous anchor ${anchor.ref} (${String(resolved.candidates.length)} candidates: ${resolved.candidates.join(', ')})`))
      continue
    }
    if (resolved.kind === 'missing') {
      stale ??= { ref: anchor.ref, found: 'missing-path' }
      notes.push(note(`stale anchor ${anchor.ref}, no such path at ${ref}`))
      continue
    }
    const contents = await contentsAt(resolved.path, ref)
    if (contents === null) {
      notes.push(note(`could not read ${resolved.path} at ${ref}; that citation was not judged`))
      continue
    }
    const lastLine = lastLineOf(contents)
    const found = staleFound(anchor, lastLine)
    if (found !== null) {
      stale ??= { ref: anchor.ref, found }
      notes.push(note(`stale anchor ${anchor.ref}, last line ${String(lastLine)}`))
    }
  }
  return { notes: notes.slice(0, 5), stale }
}

// `hash` is the body comparator, supplied by the caller. It is passed in rather
// than imported here so the pin in `test/issueGate.test.ts` — the gate imports
// the one comparator and computes no hash of its own — keeps reading the CLI,
// which is where that promise was made and where it still holds.
export async function judgeIssue({ api, repo, issueNumber, hash, policyPath = '.github/agent/review-policy.json' }) {
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) throw new Error('--issue <number> is required')
  if (!/^[^/]+\/[^/]+$/.test(repo)) throw new Error('GITHUB_REPOSITORY or --repo owner/name is required')

  let requiredPass
  try {
    requiredPass = JSON.parse(readFileSync(policyPath, 'utf8')).requiredPass
  } catch (error) {
    throw new Error(`cannot read the review policy at ${policyPath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof requiredPass !== 'string' || requiredPass === '') throw new Error(`the review policy at ${policyPath} names no requiredPass`)

  const root = `${api.base}/repos/${repo}/issues/${issueNumber}`
  const issue = (await api.getJson(root)).value
  if (typeof issue?.body !== 'string') throw new Error(`GitHub returned no body for #${issueNumber}`)
  if (issue.body.includes('\uFFFD')) {
    // A body that decoded with a replacement character cannot be hashed the way
    // the PASS hashes were taken, so print no hash at all.
    return { exitCode: 5, machineLine: `issue-gate: corrupt-body #${issueNumber}`, reason: 'the body decoded with a replacement character', notes: [], labels: [] }
  }

  const hashes = hash(issue.body)
  const anchorState = await anchorCheck({ api, repo, issueNumber, body: issue.body })

  // The newest verdict may sit on the last page: a single-page read returns an
  // older one with no error at all.
  // #1797/#1798: a verdict is the first line trimmed on both ends, the same line
  // `review-gate` reads, and a verdict-shaped line that cannot be read is a
  // refusal in its own right — "unreadable" must never equal "absent". The page
  // cap is a cap: a `rel="next"` still in hand after MAX_PAGES means the newest
  // verdict may be past it, so the gate refuses instead of deciding on a prefix.
  const verdicts = []
  const claims = []
  let pagesRead = 0
  let pending = null
  let url = `${root}/comments?per_page=100`
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { value, link } = await api.getJson(url)
    if (!Array.isArray(value)) throw new Error(`GitHub returned no comment list for #${issueNumber}`)
    pagesRead += 1
    for (const comment of value) {
      const first = String(comment?.body ?? '').split(/\r?\n/, 1)[0].trim()
      if (!first.startsWith('Issue-review:')) continue
      const match = VERDICT.exec(first)
      if (match === null || Number(match[2]) !== issueNumber) {
        claims.push({ unreadable: String(comment?.id ?? 'unknown') })
        continue
      }
      const token = match[3]
      const atLive = matchBodyForms(hashes, token)
      // #1809/#1842: a 12- to 64-digit lowercase hex token that names another
      // body is a readable claim about an older body, whatever its length and
      // whoever wrote it. Any other shape — a non-hex character, a token shorter
      // than the published 12 — is unreadable: a refused spelling must never be
      // read as an absent verdict.
      if (atLive === null && !/^[0-9a-f]{12,64}$/.test(token)) {
        claims.push({ unreadable: String(comment?.id ?? 'unknown') })
        continue
      }
      const verdict = { kind: match[1], hash: atLive?.hash ?? token, form: atLive?.form ?? null, login: String(comment?.user?.login ?? '') }
      verdicts.push(verdict)
      claims.push({ readable: verdict })
    }
    pending = nextPage(link)
    if (pending === null) break
    url = pending
  }

  const labels = (Array.isArray(issue.labels) ? issue.labels : []).map((label) => (typeof label === 'string' ? label : label?.name ?? ''))
  const agentReady = labels.includes('agent-ready')
  const held = labels.includes('hold')
  const notes = [...anchorState.notes]

  function report(code, line, reason) {
    if (agentReady && code !== 0) notes.push(`issue-gate: note #${issueNumber} carries agent-ready while ${reason}`)
    return { exitCode: code, machineLine: line, reason: reason ?? null, notes, labels }
  }

  if (pending !== null) {
    return report(
      10,
      `issue-gate: partial-verdicts #${issueNumber} pages=${String(pagesRead)}`,
      `the verdict list was not read whole: ${String(pagesRead)} pages read and a next page remained`,
    )
  }
  // A malformed line only decides while it is the newest claim: a readable
  // verdict after it is the newer conclusion, and a typo the reviewer already
  // corrected must not block the card forever.
  const newestClaim = claims.at(-1)
  if (newestClaim !== undefined && 'unreadable' in newestClaim) {
    return report(
      9,
      `issue-gate: unreadable-verdict #${issueNumber} comment ${newestClaim.unreadable}`,
      'the newest verdict-shaped comment could not be read',
    )
  }

  // The latest verdict at the live body decides, whoever wrote it — a later
  // refusal beats an earlier approval, which is what makes the Lead's rule safe.
  // The form a verdict named was decided beside the hash it read (#1809), so the
  // machine lines print the 12-digit form whatever the author spelled.
  const atBody = verdicts.filter((verdict) => verdict.form !== null)
  const latestAtBody = atBody.at(-1)
  if (latestAtBody !== undefined) {
    if (latestAtBody.login !== requiredPass) {
      return report(3, `issue-gate: bad-passer #${issueNumber} ${latestAtBody.login}`, `its verdict at the live body came from ${latestAtBody.login}, not ${requiredPass}`)
    }
    if (latestAtBody.kind === 'CHANGES') {
      return report(4, `issue-gate: changes #${issueNumber} ${latestAtBody.hash}${trimmedSuffix(latestAtBody.form)}`, 'the live verdict is CHANGES')
    }
    if (held) {
      return report(7, `issue-gate: hold #${issueNumber} ${latestAtBody.hash}${trimmedSuffix(latestAtBody.form)}`, 'the card carries hold')
    }
    if (anchorState.stale !== null) {
      return report(
        8,
        `issue-gate: stale-anchor #${issueNumber} ${latestAtBody.hash}${trimmedSuffix(latestAtBody.form)} ref=${anchorState.stale.ref} found=${anchorState.stale.found}`,
        `a citation (${anchorState.stale.ref}) does not resolve at the sha the body names`,
      )
    }
    return report(0, `issue-gate: ok #${issueNumber} ${latestAtBody.hash}${trimmedSuffix(latestAtBody.form)}`, null)
  }

  // No verdict names the live body. A PASS at an older body is the stale approval
  // this gate exists to catch; a CHANGES at an older body is still a no pass —
  // the body it refused no longer exists, and a verdict must not decide one it
  // never read — but the note names it whoever wrote it, so the list it points at
  // can be read (#1842). The line carries the live digest the next PASS must
  // spell (#1845); nothing matched here, so no ` (trimmed)` suffix is provable.
  const newestReadable = verdicts.at(-1)
  const latestPass = verdicts.filter((verdict) => verdict.login === requiredPass).at(-1)
  if (latestPass !== undefined && latestPass.kind === 'PASS') {
    return report(1, `issue-gate: stale-pass #${issueNumber} passed=${latestPass.hash} current=${hashes.raw}`, `its PASS names ${latestPass.hash}, not the live body`)
  }
  if (newestReadable !== undefined && newestReadable.kind === 'CHANGES') {
    notes.push(`issue-gate: note #${issueNumber} the newest verdict is CHANGES at ${newestReadable.hash}, which is not the live body`)
  }
  return report(2, `issue-gate: no-pass #${issueNumber} ${hashes.raw}`, 'no PASS names the live body')
}
