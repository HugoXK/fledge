// #1310: the audit chain's tail anchor.
//
// Hashing forward proves the middle of the chain and says nothing about its end,
// so a copy with the newest rows deleted verified as a shorter, clean chain. The
// last row's `<id>:<hash>` is kept in `audit_chain_head`, and
// `audit_chain_anchor_since` records that the anchor exists: either setting on its
// own is the evidence that one of them was deleted.

import { nowIso } from './time.js'

export interface AuditChainStore {
  get<T>(sql: string, ...params: unknown[]): T | undefined
  run(sql: string, ...params: unknown[]): void
  getSetting(key: string): string | undefined
  setSetting(key: string, value: string): void
}

const HEAD = 'audit_chain_head'
const ANCHOR = 'audit_chain_anchor_since'
const START = 'audit_chain_start_id'

interface AuditTail {
  id: number
  hash: string | null
}

function tailOf(store: AuditChainStore): AuditTail | null {
  return store.get<AuditTail>('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1') ?? null
}

// One setting holds the pair, so an id from one row and a hash from another cannot
// be combined into a plausible head. A NULL hash is a row from before the chain
// existed: there is no anchor it could name, which is why the narrowed overload
// exists: a caller that has already refused a NULL hash gets a string back instead
// of a fallback that could only ever write an unparseable head.
function anchorFor(tail: AuditTail & { hash: string }): string
function anchorFor(tail: AuditTail | null): string | null
function anchorFor(tail: AuditTail | null): string | null {
  return tail === null || tail.hash === null ? null : `${String(tail.id)}:${String(tail.hash)}`
}

/**
 * Read the stored tail and refuse the append when it is not the anchored head.
 * Returns the tail the caller is about to link to, so one query serves both.
 */
export function auditTailForAppend(store: AuditChainStore): AuditTail | null {
  const tail = tailOf(store)
  const head = store.getSetting(HEAD)
  if (head !== undefined) {
    const actual = anchorFor(tail)
    if (actual !== head) {
      throw new Error(`the recorded head ${head} is not the stored tail (${actual ?? 'none'}); refusing to append`)
    }
    return tail
  }
  // A marker without a head means the anchor was deleted; a copy with neither is a
  // pre-upgrade database and anchors on its first write instead of failing.
  if (store.getSetting(ANCHOR) !== undefined) {
    throw new Error('the audit chain is anchored but the head setting is missing; refusing to append')
  }
  return tail
}

/** Move the anchor onto the row just written; the first write of a chain starts it. */
export function recordAuditTailAnchor(store: AuditChainStore, row: { id: number; at: string; prevHash: string | null }): void {
  const hash = store.get<{ hash: string }>('SELECT hash FROM audit_log WHERE id = ?', row.id)?.hash
  if (hash === undefined) throw new Error(`audit row ${String(row.id)} is missing after the write; the chain cannot be anchored`)
  store.setSetting(HEAD, `${String(row.id)}:${hash}`)
  // The marker is stamped once. Only the first row of a chain sets it, so restarting
  // never re-anchors a tail somebody edited after the chain was anchored.
  if (store.getSetting(ANCHOR) === undefined) store.setSetting(ANCHOR, row.at)
  if (row.prevHash === null && store.getSetting(START) === undefined) store.setSetting(START, String(row.id))
}

/**
 * Delete one account's audit rows and re-anchor what survives. The purge is an
 * allowed deletion, recorded by its own audit row; leaving the old head in place
 * would refuse every later write, and leaving the marker without a head would do
 * the same. The start anchor is not moved, so the gap the purge left stays visible.
 */
export function purgeAuditRows(store: AuditChainStore, userId: string): void {
  store.run('DELETE FROM audit_log WHERE user_id = ?', userId)
  const head = anchorFor(tailOf(store))
  if (head === null) {
    store.run(`DELETE FROM settings WHERE key = '${HEAD}' OR key = '${ANCHOR}'`)
    return
  }
  store.setSetting(HEAD, head)
  if (store.getSetting(ANCHOR) === undefined) store.setSetting(ANCHOR, nowIso())
}

/**
 * Stamp the anchor once, on the first start of a build that knows about it. A head
 * recorded without its marker is kept byte-identical so the mismatch it describes
 * still fails verification; a marker without a head, or no hashed tail at all, is
 * left alone.
 */
export function migrateAuditAnchor(store: AuditChainStore): void {
  if (store.getSetting(ANCHOR) !== undefined) return
  const tail = tailOf(store)
  if (tail === null || tail.hash === null) return
  if (store.getSetting(HEAD) === undefined) store.setSetting(HEAD, anchorFor({ id: tail.id, hash: tail.hash }))
  store.setSetting(ANCHOR, nowIso())
}
