import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// #2027: docs/api.md described the GET /api/v1/jobs tie-break as `id DESC`,
// while the implementation orders by `created_at DESC, rowid DESC` and resolves
// the opaque cursor back to `(created_at, rowid)`. Pin the published contract
// to the shipped keyset so a client cannot implement the wrong boundary.
const root = fileURLToPath(new URL('..', import.meta.url))
const api = readFileSync(`${root}docs/api.md`, 'utf8')

test('GET /api/v1/jobs documents the rowid tie-break its cursor uses', () => {
  const bullet = api.split('\n\n').find((block) => block.includes('`cursor` is the `id` of the last job in the previous page'))
  assert.ok(bullet !== undefined, 'docs/api.md must describe the jobs cursor')
  assert.match(bullet, /created_at DESC, rowid DESC/)
  assert.doesNotMatch(bullet, /created_at DESC, id DESC/, 'the tie-break is rowid, not the random job id')
  assert.match(bullet, /`cursor` is the `id` of the last job in the previous page/, 'the public cursor stays the job id')
  assert.match(bullet, /resolves the opaque `cursor` back to that job's\s+`\(created_at, rowid\)`/)
  assert.match(bullet, /`next_cursor` is `null` on the last page/)
})
