// #1486 / #1491: the freeze guard closed a legal card because it acted on a
// scope it had read before the scope changed, and its comment never said which
// repo list it used. These pin the two behaviours that make that impossible to
// repeat silently: the scope is re-read inside every tick, and the tick prints
// the list it acted on before it closes anything.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tick } from '../scripts/freeze-guard.mjs'

function scopeFile(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'freeze-guard-'))
  const path = join(dir, 'freeze.json')
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  return path
}

const scope = (repos: string[], extra: Record<string, unknown> = {}) => ({
  start: '2026-12-04T01:20:12Z',
  end: '2026-12-05T01:20:12Z',
  rule: 'no new issues',
  repos,
  ...extra,
})

const issue = (number: number, repo: string, createdAt: string) => ({
  number,
  repository: { name: repo },
  created_at: createdAt,
})

// A card opened after the freeze began, in a repo the freeze still names.
test('a tick closes an in-scope card opened after the freeze began, and says which scope it used', async () => {
  const path = scopeFile(scope(['fledge']))
  const lines: string[] = []
  const closed: Array<{ number: number; comment: string }> = []

  const result = await tick({
    scopePath: path,
    log: (line: string) => lines.push(line),
    listIssues: async () => [issue(7, 'fledge', '2026-12-04T02:00:00Z')],
    closeIssue: async (number: number, comment: string) => {
      closed.push({ number, comment })
    },
  })

  assert.deepEqual(result.closed, [7], 'the in-scope card is closed')
  assert.deepEqual(closed.map((c) => c.number), [7])
  assert.match(
    lines.join('\n'),
    /scope: fledge \(freeze 2026-12-04T01:20:12Z -> 2026-12-05T01:20:12Z\)/,
    'the tick prints the scope it acted on before it closes anything',
  )
  assert.match(closed[0]?.comment ?? '', /scope: fledge \(freeze /, 'the close comment carries the same scope line')
  assert.match(closed[0]?.comment ?? '', /freeze:new-issue/, 'the close comment names the label it applied')
})

// The #1486 shape: the card's repo had already been dropped from the list.
test('a tick leaves a card open when its repository is not in the scope read in that same tick', async () => {
  const path = scopeFile(scope(['janus', 'daythread']))
  const closed: number[] = []

  const result = await tick({
    scopePath: path,
    log: () => {},
    listIssues: async () => [issue(1486, 'fledge', '2026-12-04T02:00:00Z')],
    closeIssue: async (number: number) => {
      closed.push(number)
    },
  })

  assert.deepEqual(result.closed, [])
  assert.deepEqual(closed, [], 'a repo that left the list is never closed')
})

test('a scope that changes between two ticks is honoured by the second, not the first', async () => {
  const path = scopeFile(scope(['fledge'], { start: '2026-12-04T01:20:12Z' }))
  const lines: string[] = []
  const closed: Array<{ number: number }> = []
  const listIssues = async () => [issue(20, 'fledge', '2026-12-04T03:00:00Z')]
  const closeIssue = async (number: number) => {
    closed.push({ number })
  }

  const first = await tick({ scopePath: path, log: (l: string) => lines.push(l), listIssues, closeIssue })
  assert.deepEqual(first.closed, [20], 'the first tick closes it while fledge is frozen')

  // The scope file loses `fledge`, exactly as it did at 16:21:38Z on 2026-12-03.
  writeFileSync(path, JSON.stringify(scope(['janus'], { start: '2026-12-04T01:20:12Z' })))
  const second = await tick({ scopePath: path, log: (l: string) => lines.push(l), listIssues, closeIssue })

  assert.deepEqual(second.closed, [], 'the second tick re-read the scope instead of reusing the first')
  assert.match(lines.join('\n'), /scope: janus \(freeze /, 'and it printed the list it actually used')
})

test('a tick that cannot read or parse the scope closes nothing and reports the read failure', async () => {
  const path = scopeFile('{"start": "2026-12-04T01:20:12Z", "repos": [')
  const lines: string[] = []
  const closed: number[] = []

  const result = await tick({
    scopePath: path,
    log: (line: string) => lines.push(line),
    listIssues: async () => [issue(9, 'fledge', '2026-12-04T02:00:00Z')],
    closeIssue: async (number: number) => {
      closed.push(number)
    },
  })

  assert.deepEqual(result.closed, [])
  assert.deepEqual(closed, [], 'a malformed file is not "everything is frozen"')
  assert.ok(result.error, 'the tick reports why it could not act')
  assert.match(lines.join('\n'), /scope unreadable/, 'and logs the failure instead of a scope line')
})
