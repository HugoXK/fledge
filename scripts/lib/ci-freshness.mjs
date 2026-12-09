// #1338: a green may not be counted when it was produced before the gate that
// would have failed it. The base's gate inputs move on, the head's check run does
// not, and nothing in the merge path asked how old the green was.
//
// The comparison is one pure function so the push-to-main sweep and its test
// share exactly one rule. It is fail-closed in every direction: no `started_at`,
// an unreadable base, an unresolvable commit — each refuses with its own line
// instead of assuming fresh.

const SHA = /^[0-9a-f]{40}$/

/** The verbs a gate-path change is named with, keyed by the `git log
 *  --name-status` letter. The wording is not cosmetic: #1772 *modified*
 *  `scripts/lib/gate-compare.mjs`, and a refusal that calls every change
 *  `added` misdescribes the base it is refusing against. */
const GATE_CHANGE_VERBS = Object.freeze({ A: 'added', M: 'modified', D: 'removed', R: 'renamed', C: 'copied', T: 'changed' })

export function changeVerb(change) {
  return typeof change === 'string' && Object.hasOwn(GATE_CHANGE_VERBS, change) ? GATE_CHANGE_VERBS[change] : 'changed'
}

/** Files whose last change on the base defines when the gate changed. Order is
 * priority: the file named in the refusal is the first of these that the gate
 * commit touched, so the recorded 11-24 commit names the ratchet's test. */
export const GATE_PATHS = [
  'test/archBoundaries.test.ts',
  'scripts/lib/arch-boundaries.mjs',
  'scripts/ci-ok.mjs',
  '.github/workflows/ci.yml',
  '.github/workflows/ci-ok-publish.yml',
  '.github/workflows/ci-ok-refresh.yml',
  '.github/agent/risk-rules.json',
  '.github/agent/review-policy.json',
  'scripts/lib/gate-compare.mjs',
]

function instantOf(value) {
  if (typeof value !== 'string' || value === '') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function isoOf(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * The refusal line for a check that started before the base's gate change, or
 * null when the check is fresh. The line carries all three facts a reader needs:
 * the check name and start, the base commit, and when it changed a gate file.
 */
export function freshnessRefusal({ checkName = 'ci-ok', startedAt, base, judgedBase, contains } = {}) {
  const started = instantOf(startedAt)
  if (started === null) return `freshness: ${checkName} has no started_at, so freshness cannot be proven; refusing`
  if (base === null || base === undefined) return 'freshness: the base gate change cannot be resolved; refusing'
  if (typeof base !== 'object') return 'freshness: the base gate change cannot be resolved; refusing'
  if (typeof base.error === 'string') return `freshness: the base gate change cannot be read (${base.error}); refusing`
  const at = instantOf(base.at)
  if (at === null || typeof base.commit !== 'string' || !SHA.test(base.commit)) {
    return 'freshness: the base gate change cannot be resolved; refusing'
  }
  const path = typeof base.path === 'string' && base.path !== '' ? base.path : 'a gate file'
  const verb = changeVerb(base.change)
  if (started < at) {
    return `freshness: ${checkName} started ${isoOf(started)}, before ${base.commit.slice(0, 8)} ${verb} ${path} on ${isoOf(at)}`
  }
  // A timestamp can be honest on a tree that never saw the gate change, and a
  // re-published verdict on an old run is exactly that: same start, old base.
  // The verdict must name the base it was judged against, and that base must
  // contain the gate commit.
  if (typeof judgedBase !== 'string' || !SHA.test(judgedBase)) {
    return `freshness: ${checkName} carries no judged base, so freshness cannot be proven; refusing`
  }
  if (typeof contains !== 'function') return 'freshness: the judged base cannot be checked for the gate change; refusing'
  if (!contains(base.commit, judgedBase)) {
    return `freshness: ${checkName} was judged against ${judgedBase.slice(0, 8)}, which does not contain the gate change ${base.commit.slice(0, 8)} ${verb} ${path} on ${isoOf(at)}; refusing`
  }
  return null
}

/**
 * Parse `git log -1 --format='%H%n%cI%n%s' --name-status` into the commit, its
 * committer instant, the first gate path it touched (by `GATE_PATHS` priority)
 * and how it touched it. A bare path (the older `--name-only` shape some callers
 * still hand a fixture) carries no status and therefore no `change`; the refusal
 * then says `changed`, which is true of every letter. Returns null when the
 * output does not resolve.
 */
export function parseGateChange(log) {
  const lines = String(log ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length < 2) return null
  const [commit, at] = lines
  if (!SHA.test(commit) || instantOf(at) === null) return null
  const changes = new Map()
  for (const line of lines.slice(2)) {
    const match = /^([AMDRCT])\d*\t(.+)$/.exec(line)
    if (match === null) continue
    const [, status, rest] = match
    // A rename or copy names both sides; the new path is the one that exists.
    const segments = rest.split('\t').filter((segment) => segment !== '')
    const path = segments[segments.length - 1]
    if (typeof path === 'string' && path !== '') changes.set(path, status)
  }
  if (changes.size === 0) {
    // The older `--name-only` shape: no status letter, so the refusal can only
    // say `changed`, which is true of every letter.
    const path = GATE_PATHS.find((candidate) => lines.includes(candidate))
    return path === undefined ? null : { commit, at, path }
  }
  const path = GATE_PATHS.find((candidate) => changes.has(candidate))
  if (path === undefined) return null
  return { commit, at, path, change: changes.get(path) }
}

/**
 * The recovery paths the refusal summary names, in order. The summary and the
 * policy paragraph in `docs/autonomous-dev.md` carry exactly this set, and
 * `test/ciOkFreshnessRecovery.test.ts` binds them so neither can drift again
 * (#1719).
 */
export const RECOVERY_PATHS = ['a push to a new head', 'a close/reopen', 'an empty commit']

/**
 * The sentence that closes a refusal summary (#1719). All three paths work the
 * same way: each starts a new `CI` run at the head, and `ci-ok-publish.yml` turns
 * that run into a verdict naming the base current at that run, so the sweep's red
 * is replaced by a fresh green. An empty commit is a push and clears it like any
 * other new head — nothing compares trees or commit counts.
 */
export const RECOVERY_SUMMARY =
  'Published by the push-to-main sweep (#1338); a push to a new head, a close/reopen or an empty commit clears it: each starts a fresh CI run judged against the base current at that moment.'

/**
 * The check-run body the sweep publishes at the unchanged head. It is a `ci-ok`
 * verdict (policy line included) so the required context turns red on the old
 * green; no new required id is introduced.
 */
export function freshnessPayload({ headSha, policy, refusal }) {
  return {
    name: 'ci-ok',
    head_sha: headSha,
    status: 'completed',
    conclusion: 'failure',
    output: {
      title: 'the check run predates the base gate change',
      summary: [
        policy.text,
        '',
        refusal,
        '',
        'reason: stale-freshness',
        `head: ${headSha}`,
        RECOVERY_SUMMARY,
      ].join('\n'),
    },
  }
}
