// Types for the approval-line matcher, so the TypeScript suite can call the real
// implementation instead of restating the grammar.
export type ApprovalRefusal =
  | 'no-line'
  | 'placeholder-line'
  | 'wrong-sha'
  | 'edited-comment'
  | 'pr-author'
  | 'not-relay'
  | 'bad-timestamp'
  | 'incoherent-instant'
  | 'split-across-comments'
  | 'api-error'
  | 'truncated-comments'
  | 'unreadable-body'
  | 'unreadable-policy'
  | 'no-patch'
  | 'impersonated'

/** Stable refusal codes, one per way a tip can fail the line check. */
export declare const APPROVAL_REFUSALS: Record<string, ApprovalRefusal>

/** The tier that needs an approval line. */
export declare const APPROVAL_TIER: 'T3'

export interface ChangedFile {
  path: string
  patch?: string
}

export type TierOutcome =
  | { ok: true; tier: string; basis: string }
  | { ok: false; code: ApprovalRefusal; reason: string }

/** The tier `classify()` computes from the changed lines, refusing a file with no patch. */
export declare function classifyChangedFiles(files: ChangedFile[], rules?: unknown): TierOutcome

export interface ApprovalComment {
  author: string
  createdAt?: string
  updatedAt?: string
  body: string
}

export interface ApprovalInput {
  headSha: string
  tier: string
  body: string | null
  comments: ApprovalComment[]
  relay: string[]
  tipAuthor: string
  /** When the tip commit was made; the approval instant may not predate it (#1761). */
  tipCommittedAt?: string
}

export type ApprovalOutcome =
  | { ok: true; required: boolean; line: string | null; author?: string; where?: string }
  | { ok: false; code: ApprovalRefusal; reason: string }

export declare function matchApprovalLine(input: ApprovalInput): ApprovalOutcome

/**
 * The tip commit's author, from GitHub's linked login or, when no account is
 * linked, a name from the policy's admitted `authors` (or `writers` on a
 * pre-split base) set. Any other name or address returns the empty string:
 * those fields are pusher-controlled, and the policy carries no address (#1555
 * B1, #1633).
 */
export declare function resolveTipAuthor(
  commit: unknown,
  policy?: { requiredPass?: string; authors?: unknown; writers?: unknown },
): string

/** True when a T3 tip has no identity the policy admits. */
export declare function refusesUnattributedTip(tier: string, tipAuthor: unknown): boolean

export declare function relayIdentities(text: string | null | undefined):
  | { ok: true; relay: string[] }
  | { ok: false; code: ApprovalRefusal; reason: string }

export declare function evaluateApprovalFromClient(options: {
  client: {
    readPull: () => Promise<{ body: string | null; headSha: string }>
    listComments: () => Promise<{ items: ApprovalComment[]; truncated: boolean }>
  }
  owner: string
  repo: string
  number: number
  headSha: string
  tier: string
  relay: string[]
  tipAuthor: string
  /** When the tip commit was made; the approval instant may not predate it (#1761). */
  tipCommittedAt?: string
}): Promise<ApprovalOutcome>
