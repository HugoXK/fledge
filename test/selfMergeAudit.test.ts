import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { json, startFakeServer } from './helpers.js'

const execFileAsync = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/self-merge-audit.mjs', import.meta.url))
const SINCE = '2026-12-10T14:00:00Z'
const UNTIL = '2026-12-10T18:00:00Z'
const HEAD_1815 = 'bf0123c089985fa8c99252cfec73c91c8da2381c'
const HEAD_1829 = '4e61411ce49d84187cbbeda8ce84bbadc014e455'

// #1820: #1815 is the incident — PASS, fence and merge all `HugoXK-bot`. #1829
// is clean: PASS and newest fence bot-minted, merge by `HugoXK`, and its head
// carries three fences that the `multi-fence` annotation must keep visible.
const FENCE_TEXT = { 1815: 'PASS at bf0123c08998; required contexts green', 1829: 'PASS at 4e61411ce49d; required contexts green' }

const pull = (over: Record<string, unknown> = {}) => ({ number: 1815, merged_at: '2026-12-10T14:37:04Z', updated_at: '2026-12-10T14:37:04Z', merged_by: { login: 'HugoXK-bot' }, head: { sha: HEAD_1815 }, ...over })
const review = (over: Record<string, unknown> = {}) => ({ id: 6281752787, state: 'APPROVED', commit_id: HEAD_1815, user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-10T14:27:50Z', ...over })
const fence = (over: Record<string, unknown> = {}) => ({ id: 61217472720, context: 'chief-merge-authorization', state: 'success', creator: { login: 'HugoXK-bot' }, created_at: '2026-12-10T14:37:01Z', description: FENCE_TEXT[1815], ...over })

// #1844: the audit reads the admitted minters from the base copy of the policy.
// The fixtures below default to today's `main` (`writers`, no `relay` key) so
// the pre-existing cases keep their verdicts; a test that changes the list says
// so on its own line.
const POLICY = { writers: ['HugoXK', 'HugoXK-bot'] }

type RoutedList = unknown[] | Record<string, unknown[]>

async function runScript(
  routes: { pulls: Array<Record<string, unknown>>; reviews: Record<string, RoutedList>; statuses: Record<string, RoutedList>; policy?: Record<string, unknown> },
  window: { since?: string; until?: string; env?: Record<string, string | undefined>; args?: string[] } = {},
): Promise<{ code: number; stdout: string; stderr: string; requests: number; policyRefs: string[] }> {
  let requests = 0
  const policyRefs: string[] = []
  const server = await startFakeServer((request: IncomingMessage, response: ServerResponse) => {
    requests += 1
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    // A routed endpoint is either one flat list (legacy fixtures: the length is
    // short, so the first page is the whole answer) or a page map that answers
    // by `?page=` and advertises the next page through `Link: rel="next"`.
    const sendList = (value: RoutedList | undefined, path: string): void => {
      const page = Number(url.searchParams.get('page') ?? '1')
      if (Array.isArray(value)) {
        json(response, 200, value)
        return
      }
      const pages = value ?? {}
      const items = Array.isArray(pages[String(page)]) ? (pages[String(page)] as unknown[]) : []
      const hasNext = Array.isArray(pages[String(page + 1)])
      const headers: Record<string, string> = hasNext
        ? { link: `<https://api.github.com${path}?per_page=100&page=${String(page + 1)}>; rel="next"` }
        : {}
      json(response, 200, items, headers)
    }
    // The real list endpoint omits `merged_by`; only the pull itself carries it.
    if (url.pathname === '/repos/o/r/pulls') {
      json(response, 200, routes.pulls.map(({ merged_by: _actor, ...rest }) => rest))
      return
    }
    if (url.pathname === '/repos/o/r/contents/.github/agent/review-policy.json') {
      policyRefs.push(url.searchParams.get('ref') ?? '')
      const text = JSON.stringify(routes.policy ?? POLICY)
      json(response, 200, { encoding: 'base64', content: Buffer.from(text, 'utf8').toString('base64') })
      return
    }
    const detail = /^\/repos\/o\/r\/pulls\/(\d+)$/.exec(url.pathname)
    if (detail !== null) {
      json(response, 200, routes.pulls.find((entry) => String(entry.number) === detail[1]) ?? { message: 'not found' })
      return
    }
    const reviews = /^\/repos\/o\/r\/pulls\/(\d+)\/reviews$/.exec(url.pathname)
    if (reviews !== null) {
      sendList(routes.reviews[reviews[1] ?? ''], url.pathname)
      return
    }
    const statuses = /^\/repos\/o\/r\/commits\/([0-9a-f]{40})\/statuses$/.exec(url.pathname)
    if (statuses !== null) {
      sendList(routes.statuses[statuses[1] ?? ''], url.pathname)
      return
    }
    json(response, 404, { message: `unexpected ${url.pathname}` })
  })
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [script, '--repo', 'o/r', '--since', window.since ?? SINCE, '--until', window.until ?? UNTIL, ...(window.args ?? [])],
      { env: { ...process.env, GITHUB_TOKEN: 'test-token', GITHUB_API_URL: server.url, ...window.env } },
    )
    return { code: 0, stdout, stderr: '', requests, policyRefs }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failed.code ?? -1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '', requests, policyRefs }
  } finally {
    await server.close()
  }
}

test('#1820: the incident merge is flagged on both signatures', async () => {
  const result = await runScript({ pulls: [pull()], reviews: { 1815: [review()] }, statuses: { [HEAD_1815]: [fence()] } })
  assert.equal(result.code, 1)
  assert.match(result.stdout, /#1815 bf0123c0 self-signed: the credential that merged \(HugoXK-bot\) also authored APPROVED review 6281752787 and created chief-merge-authorization 61217472720/)
  assert.doesNotMatch(result.stdout, /multi-fence/)
})

test('#1820: a separate merger is clean, and its three fences stay visible', async () => {
  const before = pull({ merged_at: '2026-12-10T13:59:59Z', updated_at: '2026-12-10T13:59:59Z' })
  const after = pull({ number: 1829, head: { sha: HEAD_1829 }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-10T17:18:00Z', updated_at: '2026-12-10T17:18:00Z' })
  const verdict = 'PASS at 4e61411ce49d — verdict 6284537505 — by Chief (delegated) — 2026-12-10T17:06Z — fledge#1829'
  const result = await runScript({
    pulls: [after, before],
    reviews: { 1829: [review({ id: 6284537505, commit_id: HEAD_1829, submitted_at: '2026-12-10T17:01:25Z' })] },
    statuses: { [HEAD_1829]: [fence({ id: 61234507950, created_at: '2026-12-10T17:16:27Z', description: FENCE_TEXT[1829] }), fence({ id: 61233924878, creator: { login: 'HugoXK' }, created_at: '2026-12-10T17:07:08Z', description: verdict }), fence({ id: 61233881704, created_at: '2026-12-10T17:06:32Z', description: FENCE_TEXT[1829] })] },
  })
  assert.equal(result.code, 0, result.stdout)
  assert.match(result.stdout, /self-merge-audit: 1 merged pull request\(s\); 0 self-signed; 0 unattributable/)
  assert.match(result.stdout, /#1829 4e61411c multi-fence: 61234507950 HugoXK-bot 2026-12-10T17:16:27Z generic; 61233924878 HugoXK 2026-12-10T17:07:08Z names-verdict; 61233881704 HugoXK-bot 2026-12-10T17:06:32Z generic/)
})

test('#1820: a merge with a missing object is unattributable, never clean', async () => {
  const noFence = pull({ number: 1831, head: { sha: HEAD_1829 }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-10T14:50:00Z' })
  const noReview = pull({ number: 1817 })
  const result = await runScript({
    pulls: [noFence, noReview],
    reviews: { 1831: [review({ commit_id: HEAD_1829 })], 1817: [] },
    statuses: { [HEAD_1829]: [], [HEAD_1815]: [fence({ creator: { login: 'HugoXK' } })] },
  })
  assert.equal(result.code, 1)
  assert.match(result.stdout, /#1831 4e61411c unattributable: no successful chief-merge-authorization status at the merged head/)
  assert.match(result.stdout, /#1817 bf0123c0 unattributable: no APPROVED review at the merged head/)
  assert.match(result.stdout, /self-merge-audit: 2 merged pull request\(s\); 0 self-signed; 2 unattributable/)
})

// #1820 rework: `#1833` is the delegated path — the owner mints the fence and
// merges, the bot writes the APPROVED review. It is authorised, not self-signed,
// and it must still be counted. The conflated fence signature called it a
// self-merge (comment 7620927214).
const HEAD_1833 = '85013b3ed50c185694d72804743967715ef15d20'
test('#1820: an owner press with a bot approval is authorised, not self-signed (#1833)', async () => {
  const merged = pull({ number: 1833, head: { sha: HEAD_1833 }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-11T11:49:43Z', updated_at: '2026-12-11T11:49:43Z' })
  const mint = 'PASS at 85013b3e — verdict 6297954046 — by Lead (delegated) — 2026-12-11T11:49Z — fledge#1833'
  const result = await runScript(
    {
      pulls: [merged],
      reviews: { 1833: [review({ id: 6297954046, commit_id: HEAD_1833, user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-11T11:43:05Z' })] },
      statuses: { [HEAD_1833]: [fence({ id: 61315205012, creator: { login: 'HugoXK' }, created_at: '2026-12-11T11:49:30Z', description: mint })] },
    },
    { since: '2026-12-11T00:00:00Z', until: '2026-12-11T12:00:00Z' },
  )
  assert.equal(result.code, 0, result.stdout)
  assert.doesNotMatch(result.stdout, /self-signed:/)
  assert.match(result.stdout, /self-merge-audit: 1 merged pull request\(s\); 0 self-signed; 0 unattributable/)
})

// #1820 rework: a full final page means the walk stopped on its guard, so the
// totals describe a prefix. That is a failure (exit 2), never a number (#862).
test('#1820: a full final page is a failure, not a window', async () => {
  const page = Array.from({ length: 100 }, (_, index) => ({ number: 2000 + index, merged_at: null, updated_at: '2026-12-10T17:59:00Z', head: { sha: HEAD_1829 } }))
  const result = await runScript({ pulls: page, reviews: {}, statuses: {} })
  assert.equal(result.code, 2, result.stdout)
  assert.match(result.stderr, /narrow/i)
  assert.equal(result.stdout.includes('merged pull request(s)'), false)
})

// #1820 rework: an inverted window is refused before the first request, and both
// values are echoed so the typo is visible.
test('#1820: an inverted window exits 2 before any request', async () => {
  const result = await runScript({ pulls: [pull()], reviews: { 1815: [review()] }, statuses: { [HEAD_1815]: [fence()] } }, { since: UNTIL, until: UNTIL })
  assert.equal(result.code, 2)
  assert.equal(result.requests, 0)
  assert.match(result.stderr, /2026-12-10T18:00:00Z/)
})

// #1831 review 6310066793: a head where APPROVED is followed by
// CHANGES_REQUESTED must never read clean. The newest conclusion at the merged
// head is the refusal, and the run has to name it.
const HEAD_SUPERSEDED = '0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f'
test('#1831: an approval superseded by a refusal at the same head is unattributable', async () => {
  const merged = pull({ number: 1840, head: { sha: HEAD_SUPERSEDED }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-11T11:40:00Z', updated_at: '2026-12-11T11:40:00Z' })
  const mint = 'PASS at 0f0f0f0f — verdict 6297954046 — by Lead (delegated) — 2026-12-11T11:30Z — fledge#1840'
  const result = await runScript(
    {
      pulls: [merged],
      reviews: {
        1840: [
          review({ id: 6297954046, commit_id: HEAD_SUPERSEDED, user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-11T10:00:00Z' }),
          review({ id: 6297954047, state: 'CHANGES_REQUESTED', commit_id: HEAD_SUPERSEDED, user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-11T11:00:00Z' }),
        ],
      },
      statuses: { [HEAD_SUPERSEDED]: [fence({ id: 61315205012, creator: { login: 'HugoXK' }, created_at: '2026-12-11T11:30:00Z', description: mint })] },
    },
    { since: '2026-12-11T00:00:00Z', until: '2026-12-11T12:00:00Z' },
  )
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, /#1840 0f0f0f0f unattributable: the newest review at the merged head is CHANGES_REQUESTED/)
  assert.match(result.stdout, /self-merge-audit: 1 merged pull request\(s\); 0 self-signed; 1 unattributable/)
})

// #1831 review 6310066793: the fence is a pre-merge object. One minted after
// `merged_at` cannot be that merge's authorisation, so the merge is booked rather
// than cleaned.
test('#1831: a fence minted after the merge authorises nothing', async () => {
  const merged = pull({ number: 1841, head: { sha: HEAD_SUPERSEDED }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-11T11:40:00Z', updated_at: '2026-12-11T11:40:00Z' })
  const result = await runScript(
    {
      pulls: [merged],
      reviews: { 1841: [review({ id: 6297954046, commit_id: HEAD_SUPERSEDED, user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-11T10:00:00Z' })] },
      statuses: { [HEAD_SUPERSEDED]: [fence({ id: 61330000001, creator: { login: 'HugoXK' }, created_at: '2026-12-11T12:30:00Z' })] },
    },
    { since: '2026-12-11T00:00:00Z', until: '2026-12-11T13:00:00Z' },
  )
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, /#1841 0f0f0f0f unattributable: the chief-merge-authorization status 61330000001 was created after the merge, so it authorised nothing/)
  assert.match(result.stdout, /self-merge-audit: 1 merged pull request\(s\); 0 self-signed; 1 unattributable/)
})

// #1844: the fence half only asked "did the merger mint this". A fence minted by
// a credential that is neither the merger nor an admitted relay identity is the
// shape #1827 recorded, and it must be a finding of its own — with the status
// id — not corroboration. The admitted list is read once from the base policy,
// so a pull request cannot widen it in its own tree.
const HEAD_1846 = 'c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0'

test('#1844: a fence minted outside the base policy relay list is unattributable', async () => {
  const merged = pull({ number: 1846, head: { sha: HEAD_1846 }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-10T14:40:00Z', updated_at: '2026-12-10T14:40:00Z' })
  const result = await runScript({
    pulls: [merged],
    reviews: { 1846: [review({ id: 6300000001, commit_id: HEAD_1846, user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-10T14:30:00Z' })] },
    statuses: { [HEAD_1846]: [fence({ id: 61330000010, creator: { login: 'foreign-credential' }, created_at: '2026-12-10T14:39:58Z' })] },
    policy: { relay: ['HugoXK', 'HugoXK-bot'] },
  })
  assert.equal(result.code, 1, result.stdout)
  assert.match(
    result.stdout,
    /#1846 c0c0c0c0 unattributable: the chief-merge-authorization status 61330000010 was minted by foreign-credential, who is not in the base policy relay list/,
  )
  assert.match(result.stdout, /self-merge-audit: 1 merged pull request\(s\); 0 self-signed; 1 unattributable/)
})

test('#1844: a policy without a relay key falls back to writers', async () => {
  const merged = pull({ number: 1847, head: { sha: HEAD_1846 }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-10T14:41:00Z', updated_at: '2026-12-10T14:41:00Z' })
  const result = await runScript({
    pulls: [merged],
    reviews: { 1847: [review({ id: 6300000002, commit_id: HEAD_1846, user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-10T14:31:00Z' })] },
    statuses: { [HEAD_1846]: [fence({ id: 61330000011, creator: { login: 'HugoXK-bot' }, created_at: '2026-12-10T14:40:58Z' })] },
    policy: { writers: ['HugoXK'] },
  })
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, /status 61330000011 was minted by HugoXK-bot, who is not in the base policy relay list/)
})

test('#1844: a base policy that names no identities refuses instead of admitting everyone', async () => {
  const result = await runScript({ pulls: [pull()], reviews: { 1815: [review()] }, statuses: { [HEAD_1815]: [fence()] }, policy: { writers: [] } })
  assert.equal(result.code, 2, result.stdout)
  assert.match(result.stderr, /names no relay identities/)
  assert.equal(result.stdout.includes('merged pull request(s)'), false, 'no summary line may describe a run that admitted no one')
})

test('#1844: a fence with no readable creator is its own sentence, never clean', async () => {
  const merged = pull({ number: 1848, head: { sha: HEAD_1846 }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-10T14:42:00Z', updated_at: '2026-12-10T14:42:00Z' })
  const result = await runScript({
    pulls: [merged],
    reviews: { 1848: [review({ id: 6300000003, commit_id: HEAD_1846, user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-10T14:32:00Z' })] },
    statuses: { [HEAD_1846]: [fence({ id: 61330000012, creator: {}, created_at: '2026-12-10T14:41:58Z' })] },
  })
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, /status 61330000012 carries no readable creator, so it cannot be attributed to an admitted identity/)
})

// Advisory only: a relay identity that is neither the merger nor `HugoXK`
// minted the fence. It is a fact about the record, not a ruling on who may
// mint — that stays with #1827 — so the verdict and the exit code do not move.
test('#1844: a relay mint by a third identity prints one advisory line and keeps the verdict', async () => {
  const merged = pull({ number: 1829, head: { sha: HEAD_1829 }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-10T17:18:00Z', updated_at: '2026-12-10T17:18:00Z' })
  const result = await runScript({
    pulls: [merged],
    reviews: { 1829: [review({ id: 6284537505, commit_id: HEAD_1829, user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-10T17:01:25Z' })] },
    statuses: { [HEAD_1829]: [fence({ id: 61330000013, creator: { login: 'HugoXK-bot' }, created_at: '2026-12-10T17:16:27Z' })] },
  })
  assert.equal(result.code, 0, result.stdout)
  assert.match(result.stdout, /#1829 4e61411c third-party fence: chief-merge-authorization 61330000013 minted by HugoXK-bot, merged by HugoXK, head 4e61411ce49d84187cbbeda8ce84bbadc014e455/)
  assert.match(result.stdout, /self-merge-audit: 1 merged pull request\(s\); 0 self-signed; 0 unattributable/)
})

// #1892: GitHub sets GITHUB_BASE_REF to an empty string on push events. An
// absent/blank env default must read the base policy from main, not refuse at
// startup before the audit can run.
test('#1892: an empty GITHUB_BASE_REF falls back to main', async () => {
  const result = await runScript(
    { pulls: [pull()], reviews: { 1815: [review()] }, statuses: { [HEAD_1815]: [fence()] } },
    { env: { GITHUB_BASE_REF: '' } },
  )
  assert.equal(result.code, 1, result.stderr)
  assert.equal(result.policyRefs[0], 'main')
  assert.match(result.stdout, /self-merge-audit: 1 merged pull request\(s\); 1 self-signed; 0 unattributable/)
})

test('#1892: a whitespace GITHUB_BASE_REF falls back to main', async () => {
  const result = await runScript(
    { pulls: [pull()], reviews: { 1815: [review()] }, statuses: { [HEAD_1815]: [fence()] } },
    { env: { GITHUB_BASE_REF: '   ' } },
  )
  assert.equal(result.code, 1, result.stderr)
  assert.equal(result.policyRefs[0], 'main')
  assert.match(result.stdout, /self-merge-audit: 1 merged pull request\(s\); 1 self-signed; 0 unattributable/)
})

// An explicit blank --base is a caller error, not an env default: it must
// still refuse before any request instead of quietly falling back.
test('#1892: an explicit empty --base is still refused before any request', async () => {
  const result = await runScript({ pulls: [pull()], reviews: {}, statuses: {} }, { args: ['--base', ''] })
  assert.equal(result.code, 2)
  assert.equal(result.requests, 0)
  assert.match(result.stderr, /--base must name/)
})

// #1905: list reviews and list commit statuses are paged endpoints. A single
// `per_page=100` read silently dropped page 2, so a later refusal or approval at
// the merged head — and a fence minted on a later page — was never seen.

const HEAD_PAGED_REVIEWS = '1111111111111111111111111111111111111111'
const HEAD_PAGED_STATUSES = '2222222222222222222222222222222222222222'
const HEAD_PAGED_CAP = '3333333333333333333333333333333333333333'

test('#1905: reviews are read across pages, so a refusal on page 2 supersedes the page 1 approval', async () => {
  const merged = pull({ number: 1850, head: { sha: HEAD_PAGED_REVIEWS }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-10T14:40:00Z', updated_at: '2026-12-10T14:40:00Z' })
  const filler = Array.from({ length: 99 }, (_, index) =>
    review({ id: 7000000000 + index, commit_id: 'e'.repeat(40), submitted_at: '2026-12-10T14:00:00Z' }))
  const page1 = [
    review({ id: 7000000100, commit_id: HEAD_PAGED_REVIEWS, state: 'APPROVED', user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-10T14:20:00Z' }),
    ...filler,
  ]
  const page2 = [
    review({ id: 7000000200, commit_id: HEAD_PAGED_REVIEWS, state: 'CHANGES_REQUESTED', user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-10T14:30:00Z' }),
  ]
  const result = await runScript({
    pulls: [merged],
    reviews: { 1850: { '1': page1, '2': page2 } },
    statuses: { [HEAD_PAGED_REVIEWS]: [fence({ id: 61330000020, creator: { login: 'HugoXK' }, created_at: '2026-12-10T14:39:00Z' })] },
  })
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, /#1850 11111111 unattributable: the newest review at the merged head is CHANGES_REQUESTED/)
})

test('#1905: an approval on page 2 supersedes the page 1 refusal', async () => {
  const merged = pull({ number: 1851, head: { sha: HEAD_PAGED_REVIEWS }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-10T14:40:00Z', updated_at: '2026-12-10T14:40:00Z' })
  const filler = Array.from({ length: 99 }, (_, index) =>
    review({ id: 7100000000 + index, commit_id: 'e'.repeat(40), submitted_at: '2026-12-10T14:00:00Z' }))
  const page1 = [
    review({ id: 7100000100, commit_id: HEAD_PAGED_REVIEWS, state: 'CHANGES_REQUESTED', user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-10T14:20:00Z' }),
    ...filler,
  ]
  const page2 = [
    review({ id: 7100000200, commit_id: HEAD_PAGED_REVIEWS, state: 'APPROVED', user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-10T14:30:00Z' }),
  ]
  const result = await runScript({
    pulls: [merged],
    reviews: { 1851: { '1': page1, '2': page2 } },
    statuses: { [HEAD_PAGED_REVIEWS]: [fence({ id: 61330000021, creator: { login: 'HugoXK' }, created_at: '2026-12-10T14:39:00Z' })] },
  })
  assert.equal(result.code, 0, result.stdout)
  assert.match(result.stdout, /self-merge-audit: 1 merged pull request\(s\); 0 self-signed; 0 unattributable/)
})

test('#1905: commit statuses are read across pages, so a fence on page 2 is found', async () => {
  const merged = pull({ number: 1852, head: { sha: HEAD_PAGED_STATUSES }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-10T14:40:00Z', updated_at: '2026-12-10T14:40:00Z' })
  const page1 = Array.from({ length: 100 }, (_, index) => ({
    id: 7200000000 + index,
    context: 'ci/other',
    state: 'success',
    creator: { login: 'HugoXK-bot' },
    created_at: '2026-12-10T14:00:00Z',
    description: 'other context',
  }))
  const page2 = [fence({ id: 61330000022, creator: { login: 'HugoXK' }, created_at: '2026-12-10T14:39:00Z' })]
  const result = await runScript({
    pulls: [merged],
    reviews: { 1852: [review({ id: 7200000100, commit_id: HEAD_PAGED_STATUSES, user: { login: 'HugoXK-bot' }, submitted_at: '2026-12-10T14:30:00Z' })] },
    statuses: { [HEAD_PAGED_STATUSES]: { '1': page1, '2': page2 } },
  })
  assert.equal(result.code, 0, result.stdout)
  assert.match(result.stdout, /self-merge-audit: 1 merged pull request\(s\); 0 self-signed; 0 unattributable/)
})

test('#1905: a reviews list that fills the page cap is a failure, not a prefix verdict', async () => {
  const full = Array.from({ length: 100 }, (_, index) =>
    review({ id: 7300000000 + index, commit_id: 'e'.repeat(40), submitted_at: '2026-12-10T14:00:00Z' }))
  const pages: Record<string, unknown[]> = {}
  for (let page = 1; page <= 10; page += 1) pages[String(page)] = full
  const merged = pull({ number: 1853, head: { sha: HEAD_PAGED_CAP }, merged_by: { login: 'HugoXK' }, merged_at: '2026-12-10T14:40:00Z', updated_at: '2026-12-10T14:40:00Z' })
  const result = await runScript({ pulls: [merged], reviews: { 1853: pages }, statuses: { [HEAD_PAGED_CAP]: [] } })
  assert.equal(result.code, 2, result.stdout)
  assert.match(result.stderr, /MAX_PAGES|narrow/i)
  assert.equal(result.stdout.includes('merged pull request(s)'), false)
})
