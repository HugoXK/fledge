// Which open pull request a scheduled drain may merge without a human press.
//
// The gap this closes: a pull request with every required check green sits in
// the `CLEAN` state, and `enablePullRequestAutoMerge` refuses with "Pull request
// is in clean status", so a green T0/T1 tip waits for a person to press squash.
// This planner decides one pull request at a time; the CLI applies the decision.
//
// It never decides a tier itself: the caller passes the tier computed by
// `tierForChanges`, so a label can never widen what the drain may merge.
//
// Invariants:
//   - only T0/T1 is enqueued; a T2/T3 tip still needs a PASS and reads
//     `skip:tierT2` or `skip:tierT3`.
//   - the head repository must be the base repository and the base ref must be
//     the default branch; a fork head or a release-branch base reads `skip:fork`
//     or `skip:base`. A claim the drain cannot enforce is removed from the docs.
//   - a `review:changes` label, or any `CHANGES_REQUESTED` review, blocks. The
//     gate returns `ok` for a T0/T1 tip before it reads verdicts, so a green
//     `review-gate` is not evidence that no change was requested.
//   - `VETO_LABELS` (`security-block`, `needs-owner`, `hold`, `state:hold`)
//     block, and the reason is still `hold` so no reason vocabulary changes.
//     This is the label alone, stricter than the documented label-plus-comment
//     pair, so a forgotten comment cannot let a veto through. `security-block`
//     is the Security veto (PLAYBOOK §10.4) and the only name
//     `check-verdict.sh` honours: leaving it out let a green T0/T1 tip carrying
//     the veto read `enqueue` and be merged by this drain. The operator drain
//     and this one now agree on the veto labels; this drain reads `hold` too.
//     On an armed PR the hold disarms instead of skipping (#1410): GitHub's
//     native auto-merge does not read labels, so a skip alone leaves the merge
//     armed and the hold decorative.
//   - an already queued or auto-merging pull request is skipped, never queued
//     twice.
//   - a truncated file list is not a tier: the list is capped, so a page that
//     fills the cap reads `skip:files-truncated` instead of under-tiering.
//   - every required check must be present and successful at the head SHA, and
//     the newest run of a name decides: ordering is by `started_at`, so a newer
//     `in_progress` re-run blocks an older green (PB §22.1).
//   - a head that moved between the read and the merge reads `skip:head-moved`;
//     nothing is merged on a stale read.
//   - the labels have the same staleness as the head (#1440): the hold and
//     `review:changes` inputs come from the list read once per pass, so a label
//     added while the tier, the reviews and the checks are fetched is invisible
//     to the merge that follows — and the window spans every earlier pull
//     request in the pass. The caller's fresh read carries the labels too; a
//     changed hold/changes input reads `skip:labels-moved` and names the label
//     that appeared. Only that direction is reachable: a snapshot already
//     carrying the veto returns `skip:hold`/`skip:changes` long before here.
//
// Pure: the caller supplies the pull request, its computed tier, its check
// runs, its review state and what its fresh read answered — the head and the
// labels — so every decision is executable in the suite without a token, a
// repository or a clock.

export const REQUIRED_CHECKS = ['ci-ok', 'review-gate', 'pr-lint']
export const VETO_LABELS = ['hold', 'state:hold', 'needs-owner', 'security-block']
export const CHANGES_LABEL = 'review:changes'

const SHA = /^[0-9a-f]{40}$/

function number(pr) {
  const value = Number(pr?.number ?? 0)
  return Number.isInteger(value) && value > 0 ? value : 0
}

function decision(pr, action, reason, extra = {}) {
  return {
    action,
    reason,
    number: number(pr),
    head: String(pr?.head?.sha ?? ''),
    tier: String(extra.tier ?? ''),
    // The one label that moved the input, for `labels-moved`; empty otherwise.
    detail: String(extra.detail ?? ''),
  }
}

function repoOf(pr, side) {
  return String(pr?.[side]?.repo?.full_name ?? '')
}

/** The newest run a name carries, by `started_at` (a pending run has no end). */
export function latestRun(checks, name) {
  let picked = null
  for (const check of Array.isArray(checks) ? checks : []) {
    if (String(check?.name ?? '') !== name) continue
    if (picked === null) {
      picked = check
      continue
    }
    const previous = Date.parse(String(picked.started_at ?? '')) || 0
    const next = Date.parse(String(check.started_at ?? '')) || 0
    if (next >= previous) picked = check
  }
  return picked
}

export function classifyMergeCandidate({
  pr,
  tier = '',
  checks = [],
  hold = false,
  changesRequested = false,
  observedHead = null,
  observedLabels = null,
  defaultBranch = '',
  filesTruncated = false,
} = {}) {
  if (String(pr?.state ?? 'open').toLowerCase() !== 'open') return decision(pr, 'skip', 'not-open', { tier })
  if (number(pr) === 0) return decision(pr, 'skip', 'no-number', { tier })
  if (!SHA.test(String(pr?.head?.sha ?? ''))) return decision(pr, 'skip', 'no-head', { tier })
  // #1410: an armed pull request on hold is disarmed, not merely skipped.
  // GitHub's native auto-merge does not read labels, so a hold that only skips
  // is decoration. This branch runs before the `queued` skip on purpose: that
  // skip is what made the hold unreadable in the first place. It also runs
  // before `draft`/`fork`/`base`, because clearing an arm is a safety action
  // that never merges: a held arm on a draft, a fork head or a release-branch
  // base is exactly as unsafe as one the drain could otherwise merge, and the
  // three refusals below are about the merge, not about the arm.
  const armed = pr?.auto_merge !== undefined && pr?.auto_merge !== null
  if (armed && hold) return decision(pr, 'disarm', 'hold', { tier })
  if (pr?.draft === true) return decision(pr, 'skip', 'draft', { tier })
  const headRepo = repoOf(pr, 'head')
  const baseRepo = repoOf(pr, 'base')
  if (headRepo === '' || baseRepo === '' || headRepo !== baseRepo) return decision(pr, 'skip', 'fork', { tier })
  if (defaultBranch !== '' && String(pr?.base?.ref ?? '') !== defaultBranch) return decision(pr, 'skip', 'base', { tier })
  if (armed) return decision(pr, 'skip', 'queued', { tier })
  if (hold) return decision(pr, 'skip', 'hold', { tier })
  if (changesRequested) return decision(pr, 'skip', 'changes', { tier })
  if (filesTruncated) return decision(pr, 'skip', 'files-truncated', { tier })
  if (observedHead !== null && String(observedHead) !== String(pr?.head?.sha ?? '')) {
    return decision(pr, 'skip', 'head-moved', { tier })
  }
  // #1440: the same read that re-read the head re-read the labels. A hold or a
  // `review:changes` that appeared during the pass refuses the merge; naming the
  // label is what makes the log line diagnosable without a second query.
  if (observedLabels !== null) {
    const fresh = (Array.isArray(observedLabels) ? observedLabels : []).map((label) => String(label))
    const freshHold = VETO_LABELS.some((label) => fresh.includes(label))
    const freshChanges = fresh.includes(CHANGES_LABEL)
    if (freshHold !== hold || freshChanges !== changesRequested) {
      const appeared = freshHold !== hold
        ? VETO_LABELS.find((label) => fresh.includes(label)) ?? 'hold'
        : CHANGES_LABEL
      return decision(pr, 'skip', 'labels-moved', { tier, detail: appeared })
    }
  }
  const declared = String(tier).toUpperCase()
  if (declared !== 'T0' && declared !== 'T1') {
    const reason = declared === 'T2' || declared === 'T3' ? `tier${declared}` : 'tier-unknown'
    return decision(pr, 'skip', reason, { tier: declared })
  }
  for (const name of REQUIRED_CHECKS) {
    const check = latestRun(checks, name)
    if (check === null) return decision(pr, 'skip', 'checks', { tier: declared })
    if (String(check.status ?? '') !== 'completed') return decision(pr, 'skip', 'checks', { tier: declared })
    if (String(check.conclusion ?? '') !== 'success') return decision(pr, 'skip', 'checks', { tier: declared })
  }
  return decision(pr, 'enqueue', '', { tier: declared })
}

export function planMergeClean({ entries = [], defaultBranch = '' } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const decisions = list.map((entry) => {
    const labels = Array.isArray(entry?.labels) ? entry.labels.map((label) => String(label)) : []
    const hold = VETO_LABELS.some((label) => labels.includes(label)) || entry?.hold === true
    const changesRequested = labels.includes(CHANGES_LABEL) || entry?.changesRequested === true
    return classifyMergeCandidate({
      pr: entry?.pr,
      tier: entry?.tier ?? '',
      checks: entry?.checks ?? [],
      hold,
      changesRequested,
      observedHead: entry?.observedHead ?? null,
      observedLabels: entry?.observedLabels ?? null,
      defaultBranch,
      filesTruncated: entry?.filesTruncated === true,
    })
  })
  return {
    decisions,
    candidates: decisions.filter((entry) => entry.action === 'enqueue'),
    // #1410: a separate list, so the caller cannot merge what it also disarms and
    // a loop that clears `auto_merge` never has to filter the merge list.
    disarms: decisions.filter((entry) => entry.action === 'disarm'),
  }
}
