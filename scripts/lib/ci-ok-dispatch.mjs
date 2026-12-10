// #1769: a red `ci-ok` computed under the current policy is final. The publisher
// runs on `workflow_run` only, so a verdict written before a rerun went green —
// or beside a run that can never be repeated — stays red until a new commit,
// which voids every review PASS and every approval row bound to that sha.
//
// This module is the decision half of the manual recompute: given the head a
// dispatch named, the pull requests that carry it, the runs at it and the
// actor's repository permission, it says which run the verdict is computed from
// or which one-line reason refuses. Pure: no network, no clock, no file. The
// workflow's entry (`scripts/ci-ok-recompute.mjs`) only fetches and publishes.

/** The workflow whose completion a verdict is computed from. The path is stable
 *  while `name:` is the head's to change (#1108 hole 2). */
export const CI_WORKFLOW_PATH = '.github/workflows/ci.yml'

const SHA = /^[0-9a-f]{40}$/

function refusable(text) {
  return { refusal: text }
}

/**
 * Why the named head cannot be judged, or null when it is an open pull request's
 * tip in this repository.
 *
 * A fork's head is refused rather than judged: its token is read-only, its runs
 * report `head_repository` = the fork, and a verdict published here would claim
 * a merge candidate this repository does not control. A head that is not the tip
 * of an open pull request has no run left to merge on, so a verdict for it would
 * be evidence about a commit nobody is waiting on.
 */
export function headRefusal({ head, repository, pulls }) {
  if (typeof head !== 'string' || !SHA.test(head)) {
    return `the head must be a 40-character lowercase hex sha, got ${JSON.stringify(String(head ?? '').slice(0, 40))}`
  }
  const list = (Array.isArray(pulls) ? pulls : []).filter((pull) => pull?.head?.sha === head)
  if (list.length === 0) return `the head is not any pull request's tip: no pull request names it`
  const local = list.filter((pull) => pull?.head?.repo?.full_name === repository)
  if (local.length === 0) {
    return `the head is a fork's branch (${String(list[0]?.head?.repo?.full_name ?? 'unknown repository')}); a fork head is judged only by a run of its own workflow`
  }
  const open = local.filter((pull) => pull?.state === 'open')
  if (open.length === 0) {
    const state = String(local[0]?.state ?? 'unknown')
    return `the head is not the tip of an open pull request (#${String(local[0]?.number ?? '?')} is ${state}); there is no merge candidate left to judge`
  }
  return null
}

/**
 * The completed CI run a verdict is computed from, or the reason none can be.
 *
 * The newest *completed, non-cancelled* run is chosen: `scripts/ci-ok-run.mjs`
 * skips a `cancelled` run because the run that replaced it owns the verdict, so
 * handing it that one would publish nothing and the dispatch would be a no-op on
 * exactly the shape the card is about. A head whose every run is cancelled has
 * judged nothing and is refused instead.
 */
export function runTarget({ head, runs }) {
  if (typeof head !== 'string' || !SHA.test(head)) throw new Error('the head must be a 40-character lowercase hex sha')
  const list = (Array.isArray(runs) ? runs : []).filter((run) => run?.path === CI_WORKFLOW_PATH)
  if (list.length === 0) {
    return refusable(`no CI workflow run exists at ${head}; a verdict can only be computed from a run that judged the head`)
  }
  const judged = list.filter((run) => run?.status === 'completed' && run?.conclusion !== 'cancelled')
  if (judged.length === 0) {
    const pending = list.filter((run) => run?.status !== 'completed')
    if (pending.length > 0) {
      const states = [...new Set(pending.map((run) => String(run?.status ?? 'unknown')))].join(', ')
      return refusable(`the CI run at ${head} has not completed (${String(pending.length)} run(s), ${states}); no verdict can be computed from it yet`)
    }
    return refusable(`every CI run at ${head} was cancelled, so none of them judged the head`)
  }
  const newest = judged.reduce((best, run) => (startedAt(run) > startedAt(best) ? run : best))
  const id = newest?.id
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    return refusable(`the newest completed CI run at ${head} names no run id, so it cannot be judged`)
  }
  return { runId: id, superseded: judged.length < list.length }
}

function startedAt(run) {
  const at = Date.parse(String(run?.run_started_at ?? run?.created_at ?? ''))
  return Number.isFinite(at) ? at : -1
}

/**
 * Why the dispatch actor may not recompute a verdict, or null when it may.
 *
 * `workflow_dispatch` already needs write access to the repository, so this gate
 * is the explicit form of that fact rather than a second lock: the Owner always
 * passes, and any other actor passes only on a readable `admin`, `maintain` or
 * `write` permission. An unreadable permission refuses — a gate that cannot be
 * read is not permission — and the Owner's login needs no permission read at all,
 * so the manual path stays available even when the API read is not.
 */
export function actorRefusal({ actor, owner, permission }) {
  const login = typeof actor === 'string' ? actor.trim() : ''
  if (login === '') return 'the dispatch names no actor, so the maintainer gate cannot be read'
  const repositoryOwner = typeof owner === 'string' ? owner.trim() : ''
  if (repositoryOwner !== '' && login.toLowerCase() === repositoryOwner.toLowerCase()) return null
  const level = typeof permission === 'string' ? permission.trim() : ''
  if (level === 'admin' || level === 'maintain' || level === 'write') return null
  return `the dispatch actor ${login} is not a maintainer of this repository (permission: ${level === '' ? 'unreadable' : level}); no verdict is recomputed`
}
