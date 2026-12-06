import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// The redirect carries its message in a one-shot cookie, not in the address bar
// (#472), so the refusal is read from `fledge_flash` rather than from `?error=`.
const FLASH_COOKIE = 'fledge_flash'

function errorText(response: { headers: Record<string, unknown> }): string | undefined {
  const raw = response.headers['set-cookie']
  const lines = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : []
  const line = lines.find((cookie) => cookie.startsWith(`${FLASH_COOKIE}=`))
  if (line === undefined) return undefined
  const value = line.slice(FLASH_COOKIE.length + 1).split(';')[0] ?? ''
  if (value === '') return undefined
  const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { e?: { t?: unknown } }
  return typeof parsed.e?.t === 'string' ? parsed.e.t : undefined
}

// #1630: the work-item create form is the only door that clamps its `priority`
// instead of refusing it, so `priority=150` was stored and audited as `100` —
// the most urgent rung — as if a person had chosen it. The task door next door
// refuses the same field (`integerArgument(args, 'priority', 0, 100)`), and the
// ledger is the reason the difference matters: one records a decision, the
// other invents one.
test('a work-item priority outside 0-100 is refused, not clamped', async () => {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), startScheduler: false })
  try {
    const user = makeUser(store, { login: 'work-priority-user', status: 'approved' })
    const repo = store.createRepo({
      id: 'repo_work_priority', userId: user.id, owner: 'o', name: 'wp', defaultBranch: 'main',
      tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
    })
    const { cookie, csrf } = sessionFor(built, user)
    const create = (priority?: string, title = 'Typo in the number field'): Promise<{ statusCode: number; headers: Record<string, unknown> }> =>
      built.app.inject({
        method: 'POST',
        url: `/repos/${repo.id}/work`,
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        payload: formBody({ csrf, title, priority }),
      })

    // Each of these reaches the handler with a value the field's `type="number"`
    // does not stop: a direct POST, a fraction, prose, and a number past the top
    // of the ladder.
    for (const bad of ['150', '1000', '-1', '1.5', 'abc']) {
      const response = await create(bad)
      assert.equal(response.statusCode, 302, bad)
      const message = errorText(response)
      assert.ok(message, `${bad} is refused with a sentence`)
      assert.match(message, /0.*100/, `${bad} names the range it missed`)
      assert.equal(store.listWorkItems(repo.id).length, 0, `${bad} writes no work item`)
    }
    assert.equal(
      store.listAudit(50).filter((row) => row.action === 'work_item.created').length,
      0,
      'a refused form writes no work_item.created line, so the ledger cannot claim a priority nobody chose',
    )

    // The two edges are real priorities and still land, and a blank field keeps
    // the form's documented default of 0 rather than turning into a refusal.
    for (const [input, expected] of [['0', 0], ['100', 100], [undefined, 0]] as const) {
      const title = `Priority ${String(input)}`
      const response = await create(input, title)
      assert.equal(response.statusCode, 302, String(input))
      assert.equal(errorText(response), undefined, `${String(input)} is accepted`)
      const stored = store.listWorkItems(repo.id).find((item) => item.title === title)
      assert.equal(stored?.priority, expected, `${String(input)} stores ${expected}`)
    }
  } finally {
    await built.app.close()
  }
})
