import { sha256Hex } from './secrets.js'

// #1233: a tamper-evident audit log. Each row commits to the row before it, so an
// edit, delete or reorder that does not recompute the whole chain is visible at
// the first broken id. This is SHA-256 over stored fields, not a signature: a
// database administrator who rewrites every following hash can rebuild a
// consistent chain, which the docs state rather than hide.
export const AUDIT_CHAIN_PREFIX = 'v1'

export interface AuditChainRow {
  id: number
  at: string
  user_id: string | null
  action: string
  detail: string | null
  prev_hash: string | null
  hash: string | null
}

export function auditHash(row: Pick<AuditChainRow, 'id' | 'at' | 'user_id' | 'action' | 'detail' | 'prev_hash'>): string {
  // An array, not an object: key order is part of a JSON object's bytes, and a
  // future field rename would silently change every hash. The prefix versions the
  // canonical form so a later change is a deliberate migration.
  return sha256Hex(`${AUDIT_CHAIN_PREFIX}\n${JSON.stringify([row.id, row.at, row.user_id, row.action, row.detail, row.prev_hash])}`)
}

export interface AuditChainError {
  id: number
  reason: string
}

export interface AuditChainVerification {
  ok: boolean
  total: number
  checked: number
  /** Rows before the first hashed row; they are unverified, never forged. */
  unverifiedBeforeStart: number
  startId: number | null
  /** #1310: the tail the chain was anchored at, split out of `<id>:<hash>`. */
  headId: number | null
  headHash: string | null
  /** #1310: whether `audit_chain_anchor_since` is recorded. */
  headAnchored: boolean
  errors: AuditChainError[]
}

// #1310: the head anchor is stored as `<id>:<hash>` in one setting, so a copy
// cannot end up with an id from one row and a hash from another. A malformed value
// is reported as a hash-only head: the comparison below then fails on it rather
// than silently passing.
function parseHead(head: string | null): { headId: number | null; headHash: string | null } {
  if (head === null) return { headId: null, headHash: null }
  const separator = head.indexOf(':')
  if (separator <= 0) return { headId: null, headHash: head }
  const id = Number(head.slice(0, separator))
  return { headId: Number.isInteger(id) ? id : null, headHash: head.slice(separator + 1) }
}

// `head` and `anchored` are the recorded tail anchor (#1310). Absent for a
// pre-upgrade copy, which keeps the verdicts this function always returned: there
// is no head to compare against, and the first hashed row is the boundary.
export function verifyAuditChain(rows: AuditChainRow[], startId: number | null = null, head: string | null = null, anchored = false): AuditChainVerification {
  const ordered = [...rows].sort((left, right) => left.id - right.id)
  const errors: AuditChainError[] = []
  let previousHash: string | null = null
  let start: number | null = null
  let checked = 0
  let unverifiedBeforeStart = 0
  let lastHashed: AuditChainRow | undefined

  for (const row of ordered) {
    if (row.hash === null) {
      if (start === null) {
        unverifiedBeforeStart += 1
        continue
      }
      errors.push({ id: row.id, reason: 'an unhashed row appears after the chain started' })
      continue
    }
    if (start === null) {
      start = row.id
      if (row.prev_hash !== null) errors.push({ id: row.id, reason: 'the first hashed row carries a previous hash' })
      previousHash = null
    } else if (row.prev_hash !== previousHash) {
      errors.push({ id: row.id, reason: 'prev_hash does not match the preceding row' })
    }
    if (row.hash !== auditHash(row)) errors.push({ id: row.id, reason: 'hash does not match the stored fields' })
    previousHash = row.hash
    lastHashed = row
    checked += 1
  }

  if (startId !== null) {
    if (start === null) errors.push({ id: startId, reason: `the chain start setting names #${String(startId)} but no hashed row exists` })
    else if (start !== startId) errors.push({ id: startId, reason: `the chain start setting names #${String(startId)} but the first hashed row is #${String(start)}` })
  }

  const { headId, headHash } = parseHead(head)
  // #1310: the three states an anchor can be in that are not "clean". A recorded
  // head without the marker is a copy whose marker was deleted, and a marker
  // without a head means there is nothing to compare against: both are tampered
  // copies, not fresh ones, so they fail rather than pass quietly.
  if (head !== null && !anchored) {
    errors.push({ id: headId ?? startId ?? 0, reason: 'the head setting exists but audit_chain_anchor_since is missing' })
  }
  if (anchored && head === null) {
    errors.push({ id: startId ?? 0, reason: 'the chain is anchored but the head setting is missing' })
  }
  if (anchored && head !== null) {
    // A tail that is gone and a tail whose hash is NULL are the same answer here:
    // there is no row the head can name, so the anchor no longer covers the chain.
    const tail = lastHashed === undefined ? null : `${String(lastHashed.id)}:${String(lastHashed.hash)}`
    if (tail !== head) {
      errors.push({
        id: headId ?? startId ?? 0,
        reason: `the recorded head ${head} is not the stored tail (${tail ?? 'no hashed row remains'}); the chain was truncated or re-anchored`,
      })
    }
  }

  return { ok: errors.length === 0, total: ordered.length, checked, unverifiedBeforeStart, startId: start, headId, headHash, headAnchored: anchored, errors }
}
