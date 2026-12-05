import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, type AuditRow } from '../src/db.js'
import { verifyAuditChain } from '../src/lib/auditChain.js'

function rowsOf(store: Store): AuditRow[] {
  return store.all<AuditRow>('SELECT * FROM audit_log ORDER BY id ASC')
}

test('audit rows link forward and verify from the chain start', () => {
  const store = new Store(':memory:')
  try {
    store.audit(null, 'one', 'first')
    store.audit(null, 'two', 'second')
    store.audit(null, 'three', null)
    const rows = rowsOf(store)
    assert.equal(rows.length, 3)
    assert.ok(rows[0]?.hash !== null)
    assert.equal(rows[0]?.prev_hash, null)
    assert.equal(rows[1]?.prev_hash, rows[0]?.hash)
    assert.equal(rows[2]?.prev_hash, rows[1]?.hash)
    assert.equal(store.getSetting('audit_chain_start_id'), String(rows[0]?.id))
    const result = verifyAuditChain(rows, Number(store.getSetting('audit_chain_start_id')))
    assert.equal(result.ok, true, JSON.stringify(result.errors))
    assert.equal(result.checked, 3)
    assert.equal(result.unverifiedBeforeStart, 0)
    assert.equal(result.startId, rows[0]?.id)
  } finally {
    store.close()
  }
})

test('editing a stored field fails at that row', () => {
  const store = new Store(':memory:')
  try {
    store.audit(null, 'one', 'first')
    store.audit(null, 'two', 'second')
    store.audit(null, 'three', 'third')
    const rows = rowsOf(store)
    store.run('UPDATE audit_log SET detail = ? WHERE id = ?', 'tampered', rows[1]?.id)
    const result = verifyAuditChain(rowsOf(store), Number(store.getSetting('audit_chain_start_id')))
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.id === rows[1]?.id && /hash/.test(error.reason)))
  } finally {
    store.close()
  }
})

test('deleting a row breaks the next link', () => {
  const store = new Store(':memory:')
  try {
    store.audit(null, 'one', 'first')
    store.audit(null, 'two', 'second')
    store.audit(null, 'three', 'third')
    const rows = rowsOf(store)
    store.run('DELETE FROM audit_log WHERE id = ?', rows[1]?.id)
    const result = verifyAuditChain(rowsOf(store), Number(store.getSetting('audit_chain_start_id')))
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.id === rows[2]?.id && /prev_hash/.test(error.reason)))
  } finally {
    store.close()
  }
})

test('rows written before the chain are unverified, and a null hash after the start fails', () => {
  const store = new Store(':memory:')
  try {
    store.run('INSERT INTO audit_log (at, user_id, action, detail) VALUES (?, ?, ?, ?)', '2026-01-01T00:00:00.000Z', null, 'legacy', 'before')
    store.audit(null, 'after', 'new')
    const rows = rowsOf(store)
    const start = Number(store.getSetting('audit_chain_start_id'))
    assert.equal(start, rows[1]?.id)
    const verified = verifyAuditChain(rows, start)
    assert.equal(verified.ok, true, JSON.stringify(verified.errors))
    assert.equal(verified.unverifiedBeforeStart, 1)

    store.run('INSERT INTO audit_log (at, user_id, action, detail) VALUES (?, ?, ?, ?)', '2026-01-01T00:00:01.000Z', null, 'manual', 'no hash')
    const broken = verifyAuditChain(rowsOf(store), start)
    assert.equal(broken.ok, false)
    assert.ok(broken.errors.some((error) => /unhashed row/.test(error.reason)))
  } finally {
    store.close()
  }
})

// #1310: the chain commits forward but nothing committed to the head, so deleting
// the newest rows left a copy that verified `ok` and re-anchored itself on the next
// write. These cases pin the tail anchor: the write path refuses to extend a tail
// that is not the recorded head, and the verifier reports the four legal states.

function anchorOf(store: Store): { head: string | null; anchored: boolean } {
  return {
    head: store.getSetting('audit_chain_head') ?? null,
    anchored: store.getSetting('audit_chain_anchor_since') !== undefined,
  }
}

test('#1310: deleting the newest rows makes the next write throw and the verifier name the head', () => {
  const store = new Store(':memory:')
  try {
    store.audit(null, 'one', 'first')
    store.audit(null, 'two', 'second')
    store.audit(null, 'three', 'third')
    const rows = rowsOf(store)
    const recorded = `${String(rows[2]?.id)}:${String(rows[2]?.hash)}`
    store.run('DELETE FROM audit_log WHERE id >= ?', rows[1]?.id)

    const anchor = anchorOf(store)
    assert.equal(anchor.head, recorded, 'the head is still the row that was deleted')
    const result = verifyAuditChain(rowsOf(store), Number(store.getSetting('audit_chain_start_id')), anchor.head, anchor.anchored)
    assert.equal(result.ok, false, 'a truncated tail is not a clean chain')
    assert.ok(result.errors.some((error) => error.reason.includes(recorded)), `an error names the recorded head: ${JSON.stringify(result.errors)}`)

    assert.throws(() => store.audit(null, 'four', 'after the truncation'), /head/)
    assert.equal(rowsOf(store).length, 1, 'the refused write inserted nothing')
  } finally {
    store.close()
  }
})

test('#1310: an anchored copy with the head setting deleted fails instead of passing', () => {
  const store = new Store(':memory:')
  try {
    store.audit(null, 'one', 'first')
    store.audit(null, 'two', 'second')
    store.audit(null, 'three', 'third')
    const rows = rowsOf(store)
    store.run('DELETE FROM audit_log WHERE id = ?', rows[2]?.id)
    store.run("DELETE FROM settings WHERE key = 'audit_chain_head'")

    const result = verifyAuditChain(rowsOf(store), Number(store.getSetting('audit_chain_start_id')), null, true)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.reason.includes('the head setting is missing')), JSON.stringify(result.errors))
    assert.throws(() => store.audit(null, 'four', 'after'), /head|anchor/)
  } finally {
    store.close()
  }
})

test('#1310: a head recorded without the marker fails until the migration stamps it', () => {
  const store = new Store(':memory:')
  try {
    store.audit(null, 'one', 'first')
    store.audit(null, 'two', 'second')
    store.audit(null, 'three', 'third')
    const rows = rowsOf(store)
    store.run('DELETE FROM audit_log WHERE id = ?', rows[2]?.id)
    store.run("DELETE FROM settings WHERE key = 'audit_chain_anchor_since'")

    const anchor = anchorOf(store)
    const result = verifyAuditChain(rowsOf(store), Number(store.getSetting('audit_chain_start_id')), anchor.head, anchor.anchored)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.reason.includes('audit_chain_anchor_since')), JSON.stringify(result.errors))
  } finally {
    store.close()
  }
})

test('#1310: a restart stamps the missing marker and never rewrites the recorded head', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fledge-audit-anchor-'))
  const file = join(dir, 'chain.db')
  try {
    const first = new Store(file)
    first.audit(null, 'one', 'first')
    first.audit(null, 'two', 'second')
    first.audit(null, 'three', 'third')
    const rows = rowsOf(first)
    const recorded = first.getSetting('audit_chain_head')
    assert.equal(recorded, `${String(rows[2]?.id)}:${String(rows[2]?.hash)}`)
    first.run('DELETE FROM audit_log WHERE id = ?', rows[2]?.id)
    first.run("DELETE FROM settings WHERE key = 'audit_chain_anchor_since'")
    first.close()

    const second = new Store(file)
    try {
      assert.equal(second.getSetting('audit_chain_head'), recorded, 'the migration stamps the marker, never the head')
      assert.notEqual(second.getSetting('audit_chain_anchor_since'), undefined, 'the marker is stamped')
      const result = verifyAuditChain(rowsOf(second), Number(second.getSetting('audit_chain_start_id')), recorded ?? null, true)
      assert.equal(result.ok, false, 'the head no longer matches the truncated tail')
      assert.ok(result.errors.some((error) => error.reason.includes(recorded ?? '')), JSON.stringify(result.errors))
      assert.throws(() => second.audit(null, 'four', 'after the restart'), /head/)
    } finally {
      second.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1310: an anchored copy with zero hashed rows fails the verifier and refuses the write', () => {
  const store = new Store(':memory:')
  try {
    store.run('INSERT INTO audit_log (at, user_id, action, detail) VALUES (?, ?, ?, ?)', '2026-01-01T00:00:00.000Z', null, 'legacy', 'before')
    store.audit(null, 'after', 'new')
    const rows = rowsOf(store)
    const head = store.getSetting('audit_chain_head')
    assert.equal(head, `${String(rows[1]?.id)}:${String(rows[1]?.hash)}`)
    store.run('DELETE FROM audit_log WHERE id >= ?', rows[1]?.id)

    const result = verifyAuditChain(rowsOf(store), Number(store.getSetting('audit_chain_start_id')), head ?? null, true)
    assert.equal(result.ok, false, 'checked 0 on an anchored copy is a failure, not a clean empty copy')
    assert.equal(result.checked, 0)
    assert.ok(result.errors.some((error) => error.reason.includes(head ?? '')), JSON.stringify(result.errors))

    assert.throws(() => store.audit(null, 'after-the-delete', 'second'), /head/)
    assert.equal(rowsOf(store).length, 1, 'no row lands')
    assert.equal(store.getSetting('audit_chain_head'), head, 'the head is unchanged')
  } finally {
    store.close()
  }
})

test('#1310: a pre-upgrade copy still verifies and the first write anchors it', () => {
  const store = new Store(':memory:')
  try {
    store.run('INSERT INTO audit_log (at, user_id, action, detail) VALUES (?, ?, ?, ?)', '2026-01-01T00:00:00.000Z', null, 'legacy', 'before')
    store.audit(null, 'after', 'new')
    // The pre-upgrade shape: neither setting recorded.
    store.run("DELETE FROM settings WHERE key IN ('audit_chain_head', 'audit_chain_anchor_since')")
    const anchor = anchorOf(store)
    assert.equal(anchor.head, null)
    assert.equal(anchor.anchored, false)

    const result = verifyAuditChain(rowsOf(store), Number(store.getSetting('audit_chain_start_id')), anchor.head, anchor.anchored)
    assert.equal(result.ok, true, JSON.stringify(result.errors))
    assert.equal(result.unverifiedBeforeStart, 1)
    assert.equal(result.headAnchored, false)

    store.audit(null, 'next', 'appended')
    const rows = rowsOf(store)
    assert.equal(rows.length, 3, 'a pre-upgrade copy still appends')
    assert.equal(store.getSetting('audit_chain_head'), `${String(rows[2]?.id)}:${String(rows[2]?.hash)}`, 'the first write anchors the new tail')
    assert.notEqual(store.getSetting('audit_chain_anchor_since'), undefined, 'and stamps the marker once')
  } finally {
    store.close()
  }
})

const root = fileURLToPath(new URL('..', import.meta.url))

/** Run the checked-in verifier the way an operator does, in a child process. */
function verifyCli(args: string[]): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, ['--import', 'tsx', join(root, 'scripts/audit-verify.ts'), ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env },
    timeout: 180_000,
  })
}

test('#1310: the verifier reports the tail anchor and fails a copy whose newest rows are gone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-anchor-'))
  const file = join(dir, 'audit.db')
  try {
    const store = new Store(file)
    store.audit(null, 'one', 'first')
    store.audit(null, 'two', 'second')
    store.audit(null, 'three', 'third')
    const rows = rowsOf(store)
    const head = store.getSetting('audit_chain_head')
    assert.equal(head, `${String(rows[2]?.id)}:${String(rows[2]?.hash)}`)
    store.close()

    const clean = verifyCli(['--db', file, '--json'])
    assert.equal(clean.status, 0, String(clean.stderr))
    const parsed = JSON.parse(String(clean.stdout)) as { ok: boolean; headId: number; headHash: string; headAnchored: boolean }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.headAnchored, true)
    assert.equal(`${String(parsed.headId)}:${parsed.headHash}`, head)
    assert.equal(verifyCli(['--db', file]).status, 0)

    // The copy an attacker would hand over: the tail is gone, and the start anchor
    // is gone with it so the chain reads like a short clean one.
    const tampered = new Store(file)
    tampered.run('DELETE FROM audit_log WHERE id >= ?', rows[2]?.id)
    tampered.run("DELETE FROM settings WHERE key = 'audit_chain_start_id'")
    tampered.close()

    const failed = verifyCli(['--db', file, '--json'])
    assert.equal(failed.status, 1, String(failed.stdout))
    const verdict = JSON.parse(String(failed.stdout)) as { ok: boolean; errors: Array<{ reason: string }> }
    assert.equal(verdict.ok, false)
    assert.ok(verdict.errors.some((error) => error.reason.includes(head ?? '')), JSON.stringify(verdict.errors))
    const text = verifyCli(['--db', file])
    assert.equal(text.status, 1)
    assert.match(String(text.stderr), /FAIL .*head/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1497: the constructor migration anchors an existing chain whose settings are both absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-migrate-'))
  const file = join(dir, 'migrate.db')
  try {
    const seeded = new Store(file)
    seeded.audit(null, 'one', 'first')
    seeded.audit(null, 'two', 'second')
    seeded.audit(null, 'three', 'third')
    const rows = rowsOf(seeded)
    const expected = `${String(rows[2]?.id)}:${String(rows[2]?.hash)}`
    // The shape an operator meets across an upgrade: hashed rows, and neither anchor setting.
    seeded.run("DELETE FROM settings WHERE key IN ('audit_chain_head', 'audit_chain_anchor_since')")
    seeded.close()

    // The migration an operator actually runs: the constructor, never migrateAuditAnchor directly.
    const migrated = new Store(file)
    let stamped: string | undefined
    try {
      assert.equal(migrated.getSetting('audit_chain_head'), expected, 'the migration writes the head it found')
      stamped = migrated.getSetting('audit_chain_anchor_since')
      assert.notEqual(stamped, undefined, 'the marker is stamped beside the head')
      const result = verifyAuditChain(rowsOf(migrated), Number(migrated.getSetting('audit_chain_start_id')), migrated.getSetting('audit_chain_head') ?? null, true)
      assert.equal(result.ok, true, JSON.stringify(result.errors))
      assert.equal(result.headAnchored, true)
      assert.equal(`${String(result.headId)}:${String(result.headHash)}`, expected)
    } finally {
      migrated.close()
    }

    const reopened = new Store(file)
    try {
      assert.equal(reopened.getSetting('audit_chain_head'), expected, 'a second start leaves the head byte-identical')
      assert.equal(reopened.getSetting('audit_chain_anchor_since'), stamped, 'the migration stamps once and never re-stamps')
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1497: the verifier prints the tail-anchor line an operator reads, on every outcome', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-text-'))
  const file = join(dir, 'text.db')
  try {
    const store = new Store(file)
    store.audit(null, 'one', 'first')
    store.audit(null, 'two', 'second')
    const rows = rowsOf(store)
    store.close()

    const clean = verifyCli(['--db', file])
    assert.equal(clean.status, 0, String(clean.stderr))
    assert.ok(
      String(clean.stdout).split('\n').includes(`audit: tail anchor head #${String(rows[1]?.id)} hash ${String(rows[1]?.hash)}, anchored`),
      String(clean.stdout),
    )

    // A pre-upgrade copy has no head: the line has to say so instead of reading like a clean chain.
    const pre = new Store(file)
    pre.run("DELETE FROM settings WHERE key IN ('audit_chain_head', 'audit_chain_anchor_since')")
    pre.close()
    const legacy = verifyCli(['--db', file])
    assert.equal(legacy.status, 0, String(legacy.stderr))
    assert.ok(String(legacy.stdout).split('\n').includes('audit: tail anchor head #none hash none, not anchored'), String(legacy.stdout))

    // A copy whose newest rows are gone: the head line lands on stderr beside the failure.
    const truncated = new Store(file)
    truncated.run('DELETE FROM audit_log WHERE id >= ?', rows[1]?.id)
    truncated.close()
    const failed = verifyCli(['--db', file])
    assert.equal(failed.status, 1)
    assert.match(String(failed.stderr), /FAIL .*head/)
    assert.ok(
      String(failed.stderr).split('\n').includes(`audit: tail anchor head #${String(rows[1]?.id)} hash ${String(rows[1]?.hash)}, anchored`),
      String(failed.stderr),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
