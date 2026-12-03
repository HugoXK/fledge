// #1396: the routing row `#1395` writes is advisory until the merge gate reads
// it. This module is that read — a pure decision, so the gate can be tested
// without a fake pull request, and `tryMerge` only has to record the answer.

import type { ReviewRoutingRow } from '../db/reviewRouting.js'
import type { ReviewInfo } from '../repos/github.js'

export interface OwnershipBlock {
  /** Non-null when the merge must be refused: the locator the record quotes. */
  detail: string | null
  /** The recorded fallback (`token:reviewer`) when one lifted the gate. */
  fallback: string | null
}

/**
 * The ownership requirement one recorded routing decision puts on a merge.
 *
 * - No row: nothing was recorded for this pull request, so nothing is enforced.
 *   The gate cannot invent an owner it was never given; a repository that never
 *   routed reviews keeps today's behaviour.
 * - `team-entry-unexpanded`: the matched rule named a team, teams are never
 *   expanded, and the platform has no approvable identity — so a generic
 *   maintainer approval must not stand in. The refusal names the token.
 * - Any other fallback token: the row recorded a fallback reviewer, and the
 *   recorded decision is honoured. The token is returned so the merge record can
 *   quote what the merge stood on.
 * - Otherwise at least one required owner must carry an `APPROVED` review,
 *   matched case-insensitively, because GitHub logins are not case-sensitive.
 *   `COMMENTED` never counts: the platform's own review jobs post comments
 *   (`src/jobs/service.ts`), so only a human approval is a signal.
 */
export function ownershipBlock(row: ReviewRoutingRow | undefined, reviews: readonly ReviewInfo[]): OwnershipBlock {
  if (row === undefined) return { detail: null, fallback: null }
  if (row.fallback_reason === 'team-entry-unexpanded') return { detail: 'team-entry-unexpanded', fallback: null }
  if (row.fallback_reason !== null) {
    return {
      detail: null,
      fallback: row.reviewer === null ? row.fallback_reason : `${row.fallback_reason}:${row.reviewer}`,
    }
  }
  if (row.required_owners.length === 0) return { detail: null, fallback: null }
  const approved = new Set(reviews
    .filter((review) => review.user !== '' && review.state === 'APPROVED')
    .map((review) => review.user.toLowerCase()))
  if (row.required_owners.some((owner) => approved.has(owner.toLowerCase()))) return { detail: null, fallback: null }
  const owners = row.required_owners.map((owner) => `@${owner}`).join(', ')
  const rule = row.rule_path === null
    ? 'CODEOWNERS'
    : row.rule_line === null ? row.rule_path : `${row.rule_path}:${row.rule_line}`
  return { detail: `${owners} (${rule})`, fallback: null }
}
