// #1396: the routing row `#1395` writes is advisory until the merge gate reads
// it. This module is that read — a pure decision, so the gate can be tested
// without a fake pull request, and `tryMerge` only has to record the answer.

import type { ReviewRoutingRow } from '../db/reviewRouting.js'
import type { ReviewInfo } from '../repos/github.js'

export type OwnershipRefusal =
  | 'OWNERSHIP_APPROVAL_MISSING'
  | 'OWNERSHIP_OWNER_UNAVAILABLE'
  | 'OWNERSHIP_ROUTING_BUDGET'
  | 'OWNERSHIP_DECISION_STALE'
  | 'OWNERSHIP_DECISION_UNAVAILABLE'

export interface OwnershipBlock {
  /** Non-null when the merge must be refused: the locator the record quotes. */
  detail: string | null
  /** The refusal code when `detail` is set; null otherwise. */
  code: OwnershipRefusal | null
  /** The recorded fallback (`token:reviewer`) when one lifted the gate. */
  fallback: string | null
  /**
   * Set when the only required owner is the pull request's author, whom GitHub
   * never lets approve its own change: the requirement is exempt, and the caller
   * records the token so the merge says why it went through.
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
}

const NO_REQUIREMENT: OwnershipBlock = { detail: null, code: null, fallback: null, exemption: null }

function ruleOf(row: ReviewRoutingRow): string {
  return row.rule_path === null
    ? 'CODEOWNERS'
    : row.rule_line === null ? row.rule_path : `${row.rule_path}:${row.rule_line}`
}

function ownersDetail(owners: readonly string[], row: ReviewRoutingRow): string {
  return `${owners.map((owner) => `@${owner}`).join(', ')} (${ruleOf(row)})`
}

/**
 * The ownership requirement one recorded routing decision puts on a merge.
 *
 * - No row: nothing was ever decided for this pull request. A repository that
 *   never routed reviews, and a pull request that never reached a decision, keep
 *   today's behaviour; a *failed* decision leaves a row (#1396) so it cannot be
 *   mistaken for this state.
 * - `routing-unavailable`: the decision could not be taken. The row exists
 *   precisely so this state refuses instead of passing as "no requirement".
 * - A row taken at another head: the diff has moved since the decision, so the
 *   recorded owner list may no longer cover it. Refused, with its own code.
 *   Rows written before the tip was recorded carry no head and are refused the
 *   same way: a decision nobody can tie to a tip is not a decision.
 * - A fallback token from a *matched* rule never lifts the requirement (#1396
 *   review, Product ruling (a)): the fallback substitutes the reviewer, never
 *   the owners. `team-entry-unexpanded` refuses with its token; `owner-unavailable`
 *   refuses because the matched entry has no resolvable login; `routing-budget`
 *   refuses because a rule matched outside the matching budget; `owner-overloaded`
 *   still requires the recorded owners, and only quotes its token when they have
 *   not approved. The one token that lifts is `no-rule-maintainer-fallback` —
 *   no rule matched, so there is no owner to require and the maintainer is a
 *   legitimate stand-in.
 * - Otherwise at least one required owner must carry an `APPROVED` review,
 *   matched case-insensitively, because GitHub logins are not case-sensitive.
 *   `COMMENTED` never counts: the platform's own review jobs post comments
 *   (`src/jobs/service.ts`), so only a human approval is a signal.
 * - The author is removed from the owner list first, exactly as GitHub does: a
 *   pull request author can never approve its own change. When that leaves no
 *   owner, the requirement is exempt and the token is returned for the record.
 */
export function ownershipBlock(input: OwnershipInput): OwnershipBlock {
  const { row, reviews, headSha, author } = input
  if (row === undefined) return NO_REQUIREMENT
  if (row.fallback_reason === 'routing-unavailable') {
    return { detail: 'routing-unavailable', code: 'OWNERSHIP_DECISION_UNAVAILABLE', fallback: null, exemption: null }
  }
  if (row.head_sha === null || row.head_sha !== headSha) {
    return {
      detail: `${row.head_sha === null ? 'no recorded tip' : row.head_sha.slice(0, 12)} (head ${headSha.slice(0, 12)})`,
      code: 'OWNERSHIP_DECISION_STALE',
      fallback: null,
      exemption: null,
    }
  }
  // The split is by whether the row knows an owner, not by the token string
  // (#1396 review): a matched-rule row that recorded owners requires them even
  // when the token says the reviewer was busy; only a row that never named an
  // owner can stand down.
  const token = row.fallback_reason
  if (row.required_owners.length > 0) {
    const required = row.required_owners.filter((owner) => owner.toLowerCase() !== author.toLowerCase())
    if (required.length === 0) {
      // The row knew an owner and the merge-time set emptied only because that
      // owner is the author. GitHub forbids self-approval, so the requirement is
      // exempt; the caller records the token, never a silent pass.
      return { detail: null, code: null, fallback: null, exemption: 'author-owner' }
    }
    const approved = new Set(reviews
      .filter((review) => review.user !== '' && review.state === 'APPROVED')
      .map((review) => review.user.toLowerCase()))
    if (required.some((owner) => approved.has(owner.toLowerCase()))) return NO_REQUIREMENT
    const detail = token === 'owner-overloaded'
      ? `${ownersDetail(required, row)}; owner-overloaded`
      : ownersDetail(required, row)
    return { detail, code: 'OWNERSHIP_APPROVAL_MISSING', fallback: null, exemption: null }
  }
  if (token === 'no-rule-maintainer-fallback') {
    return {
      detail: null,
      code: null,
      fallback: row.reviewer === null ? token : `${token}:${row.reviewer}`,
      exemption: null,
    }
  }
  if (token === 'team-entry-unexpanded') {
    return { detail: 'team-entry-unexpanded', code: 'OWNERSHIP_APPROVAL_MISSING', fallback: null, exemption: null }
  }
  if (token === 'owner-unavailable') {
    return {
      detail: `unresolvable CODEOWNERS entry (${ruleOf(row)})`,
      code: 'OWNERSHIP_OWNER_UNAVAILABLE',
      fallback: null,
      exemption: null,
    }
  }
  if (token === 'routing-budget') {
    return { detail: 'routing-budget', code: 'OWNERSHIP_ROUTING_BUDGET', fallback: null, exemption: null }
  }
  return NO_REQUIREMENT
}
