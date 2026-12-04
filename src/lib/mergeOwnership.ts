// #1396: the routing row `#1395` writes is advisory until the merge gate reads
// it. This module is that read — a pure decision, so the gate can be tested
// without a fake pull request, and `tryMerge` only has to record the answer.

import type { ReviewRoutingRow } from '../db/reviewRouting.js'
import type { ReviewInfo } from '../repos/github.js'

export type OwnershipRefusal =
  | 'OWNERSHIP_APPROVAL_MISSING'
  | 'OWNERSHIP_FALLBACK_NOT_APPROVED'
  | 'OWNERSHIP_DECISION_UNAVAILABLE'
  | 'OWNERSHIP_ROUTING_UNREADABLE'

export interface OwnershipBlock {
  /** Non-null when the merge must be refused: the locator the record quotes. */
  detail: string | null
  /** The refusal code when `detail` is set; null otherwise. */
  code: OwnershipRefusal | null
  /** The recorded fallback (`token:reviewer`) when one lifted the gate. */
  fallback: string | null
  /**
   * Set when the only required login is the pull request's author, whom GitHub
   * never lets approve its own change: the requirement is exempt, and the caller
   * records `<token-or-none>:@<excluded login>` so the merge says why it went
   * through and who was left out. `none` is a token-less owner row.
   */
  exemption: string | null
}

export interface OwnershipInput {
  row: ReviewRoutingRow | undefined
  reviews: readonly ReviewInfo[]
  /** The head the merge would land on. A decision taken at another tip is stale. */
  headSha: string
  /** The pull request's author login, which GitHub never counts as an approver. */
  author: string
  /**
   * Whether this repository routes reviews at all (reviewer enabled and the
   * review permission granted). A repository that never routes records no
   * decision, so an absent row is not a missing decision there.
   */
  routingExpected: boolean
  /** The repository as GitHub names it (the owner login and the repository name). */
  repo: string
  /** The pull request the decision belongs to, quoted in the absent-row refusal. */
  prUrl: string
}

const NO_REQUIREMENT: OwnershipBlock = { detail: null, code: null, fallback: null, exemption: null }

/**
 * A login as the gate compares it: trimmed, and absent when nothing is left.
 * `review_routing.reviewer` is a plain string on the writer's side, so a row can
 * carry `''` where the login was empty; reading that as a requirement would
 * invent a deadlock no approval can satisfy.
 */
function loginOf(value: string | null): string | null {
  if (value === null) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function ruleOf(row: ReviewRoutingRow): string {
  return row.rule_path === null
    ? 'CODEOWNERS'
    : row.rule_line === null ? row.rule_path : `${row.rule_path}:${row.rule_line}`
}

function ownersDetail(owners: readonly string[], row: ReviewRoutingRow): string {
  return `${owners.map((owner) => `@${owner.trim()}`).join(', ')} (${ruleOf(row)})`
}

/**
 * The ownership requirement one recorded routing decision puts on a merge.
 *
 * Refusal order for one row, so the codes never overlap: an unreadable row, then
 * a diff identity that is not the head being merged, then the token table.
 *
 * - `routing-unavailable`: the decision could not be taken. The row exists
 *   precisely so this state refuses instead of passing as "no requirement".
 * - No row where reviews are routed: nothing decided this pull request. The
 *   routing slice writes a row before it enqueues the review, so the merge
 *   refuses rather than reading absence as "no requirement" — the same refusal
 *   code as a missing approval, because no owner was asked to approve anything.
 *   A repository that does not route reviews records no decision at all and keeps
 *   merging as it did before.
 * - A row taken at another head: the diff has moved since the decision, so the
 *   recorded owner list may no longer cover it. A row written before the head was
 *   recorded carries NULL, which means "unknown" and refuses the same way: a
 *   decision nobody can tie to a tip is not a decision. Both refusals share
 *   `OWNERSHIP_APPROVAL_MISSING`, the code for "nothing here can approve this",
 *   and their detail says which half failed.
 * - A fallback token is a stand-in reviewer, never a pass (#1396 seat consensus).
 *   `no-rule-maintainer-fallback`, its two split tokens (#1523
 *   `no-codeowners-file` and `no-rule-matched-paths`), `owner-unavailable` and
 *   `routing-budget` lift only when the login the row records carries the
 *   `APPROVED` review;
 *   `owner-overloaded` names owners, so one of them must approve. A refusal names
 *   the requirement that failed, not who approved: `OWNERSHIP_FALLBACK_NOT_APPROVED`
 *   for the recorded login, `OWNERSHIP_APPROVAL_MISSING` for owners and teams.
 * - Otherwise at least one required owner must carry an `APPROVED` review,
 *   matched case-insensitively, because GitHub logins are not case-sensitive.
 *   `COMMENTED` never counts: the platform's own review jobs post comments
 *   (`src/jobs/service.ts`), so only a human approval is a signal.
 * - The author is removed from the owner list first, exactly as GitHub does: a
 *   pull request author can never approve its own change. When that leaves no
 *   owner, the requirement is exempt and the token is returned for the record.
 */
export function ownershipBlock(input: OwnershipInput): OwnershipBlock {
  const { row, reviews, headSha, author, routingExpected, repo, prUrl } = input
  if (row === undefined) {
    if (!routingExpected) return NO_REQUIREMENT
    return {
      detail: `routing row absent: ${repo} (${prUrl})`,
      code: 'OWNERSHIP_APPROVAL_MISSING',
      fallback: null,
      exemption: null,
    }
  }
  if (row.unreadable !== null) {
    return { detail: `unreadable review_routing.${row.unreadable}`, code: 'OWNERSHIP_ROUTING_UNREADABLE', fallback: null, exemption: null }
  }
  if (row.decided_head_sha === null) {
    return { detail: 'head unknown (row predates binding)', code: 'OWNERSHIP_APPROVAL_MISSING', fallback: null, exemption: null }
  }
  if (row.decided_head_sha !== headSha) {
    return {
      detail: `row records ${row.decided_head_sha}, head is ${headSha}`,
      code: 'OWNERSHIP_APPROVAL_MISSING',
      fallback: null,
      exemption: null,
    }
  }
  const token = row.fallback_reason
  const approved = new Set(reviews
    .filter((review) => review.state === 'APPROVED')
    .map((review) => loginOf(review.user)?.toLowerCase())
    .filter((login): login is string => login !== undefined))
  const authorLogin = loginOf(author)
  if (token === 'routing-unavailable') {
    return { detail: 'routing-unavailable', code: 'OWNERSHIP_DECISION_UNAVAILABLE', fallback: null, exemption: null }
  }
  // One rule, applied to every login the gate would require: the pull request
  // author is never an approver of their own change (GitHub forbids it), so the
  // author is removed from the recorded owners and from the recorded substitute.
  // When that empties the requirement, the caller records the exemption on the
  // merge path; the routing row is left as it was written.
  const notAuthor = (login: string): boolean => authorLogin === null || login.toLowerCase() !== authorLogin.toLowerCase()
  const recordedOwners = row.required_owners.map((owner) => owner.trim())
  if (recordedOwners.length > 0) {
    const required = recordedOwners.filter(notAuthor)
    if (required.length === 0) {
      // The author was the only owner: a recorded exemption. Blank entries are not
      // an exemption — nobody can approve them, so they stay a refusal.
      if (recordedOwners.some((owner) => !notAuthor(owner))) {
        // The excluded login is the author as compared, and the token is the row's
        // own (or `none` on a token-less owner row): with zero approvals at the tip
        // this record is the only evidence the gate ran instead of being bypassed.
        return { detail: null, code: null, fallback: null, exemption: `${token ?? 'none'}:@${authorLogin ?? ''}` }
      }
      return { detail: 'no approvable owner login recorded', code: 'OWNERSHIP_APPROVAL_MISSING', fallback: null, exemption: null }
    }
    if (required.some((owner) => owner !== '' && approved.has(owner.toLowerCase()))) return NO_REQUIREMENT
    // The load limit gates routing assignment, not the owner's ability to press
    // approve, so a busy owner is still the approver and the recorded maintainer
    // is not a substitute.
    const detail = token === 'owner-overloaded'
      ? `${ownersDetail(required, row)}; owner-overloaded${row.load_at_decision === null ? '' : ` (load ${String(row.load_at_decision)})`}`
      : ownersDetail(required, row)
    return { detail, code: 'OWNERSHIP_APPROVAL_MISSING', fallback: null, exemption: null }
  }
  if (token === 'team-entry-unexpanded') {
    return { detail: 'team-entry-unexpanded', code: 'OWNERSHIP_APPROVAL_MISSING', fallback: null, exemption: null }
  }
  const reviewer = loginOf(row.reviewer)
  // The recorded substitute is excluded by the same rule; when it was the only
  // login the gate would require, the requirement is exempt rather than deadlocked.
  if (reviewer !== null && !notAuthor(reviewer)) {
    return { detail: null, code: null, fallback: null, exemption: `${token ?? 'none'}:@${reviewer}` }
  }
  // #1523: the split tokens are the same no-rule decision, so they take this
  // arm (and this detail shape) rather than the generic fallback arm below.
  if (token === 'no-rule-maintainer-fallback' || token === 'no-codeowners-file' || token === 'no-rule-matched-paths') {
    // A row that named nobody — the column is nullable, and the writer can store
    // an empty login — stands on any approval at the tip.
    if (reviewer === null) {
      if (approved.size > 0) return { detail: null, code: null, fallback: token, exemption: null }
      return { detail: token, code: 'OWNERSHIP_APPROVAL_MISSING', fallback: null, exemption: null }
    }
    if (approved.has(reviewer.toLowerCase())) {
      return { detail: null, code: null, fallback: `${token}:${reviewer}`, exemption: null }
    }
    return {
      detail: `${token}:@${reviewer} (no rule matched)`,
      code: 'OWNERSHIP_APPROVAL_MISSING',
      fallback: null,
      exemption: null,
    }
  }
  // Every remaining token records the one login that stands in for the reviewer:
  // it must carry the approval itself, and a renamed or deleted login cannot.
  if (reviewer !== null && approved.has(reviewer.toLowerCase())) {
    return { detail: null, code: null, fallback: `${token ?? 'none'}:${reviewer}`, exemption: null }
  }
  const detail = reviewer === null
    ? String(token ?? 'no-fallback-reviewer')
    : `${token}:@${reviewer} (${row.rule_path === null ? 'no rule resolved' : ruleOf(row)})`
  return { detail, code: 'OWNERSHIP_FALLBACK_NOT_APPROVED', fallback: null, exemption: null }
}
