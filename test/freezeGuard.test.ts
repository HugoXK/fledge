// #1486 / #1491: the freeze guard closed a legal card because it acted on a
// scope it had read before the scope changed, and its comment never said which
// repo list it used. These pin the two behaviours that make that impossible to
// repeat silently: the scope is re-read inside every tick, and the tick prints
// the list it acted on before it closes anything.
//
// The review of #1770 found five more ways the close path could write a wrong or
// lossy record; each one has a case below, because none of them made the four
// original shapes fail.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeFrozenIssue, listScopedIssues, tick } from '../scripts/freeze-guard.mjs'

const WRITER = 'HugoXK'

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
  const closed: Array<{ repo: string; number: number; comment: string }> = []

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: (line: string) => lines.push(line),
    listIssues: async () => [issue(7, 'fledge', '2026-12-04T02:00:00Z')],
    closeIssue: async (request: { repo: string; number: number; comment: string }) => {
      closed.push(request)
    },
  })

  assert.deepEqual(result.closed, ['fledge#7'], 'the in-scope card is closed, named by repo as well as number')
  assert.deepEqual(closed.map((c) => `${c.repo}#${c.number}`), ['fledge#7'], 'the close carries the repo it belongs to')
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
  const closed: string[] = []

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: () => {},
    listIssues: async () => [issue(1486, 'fledge', '2026-12-04T02:00:00Z')],
    closeIssue: async ({ repo, number }: { repo: string; number: number }) => {
      closed.push(`${repo}#${number}`)
    },
  })

  assert.deepEqual(result.closed, [])
  assert.deepEqual(closed, [], 'a repo that left the list is never closed')
})

test('a scope that changes between two ticks is honoured by the second, not the first', async () => {
  const path = scopeFile(scope(['fledge'], { start: '2026-12-04T01:20:12Z' }))
  const lines: string[] = []
  const closed: string[] = []
  const listIssues = async () => [issue(20, 'fledge', '2026-12-04T03:00:00Z')]
  const closeIssue = async ({ repo, number }: { repo: string; number: number }) => {
    closed.push(`${repo}#${number}`)
  }

  const first = await tick({ scopePath: path, writer: WRITER, log: (l: string) => lines.push(l), listIssues, closeIssue })
  assert.deepEqual(first.closed, ['fledge#20'], 'the first tick closes it while fledge is frozen')

  // The scope file loses `fledge`, exactly as it did at 16:21:38Z on 2026-12-03.
  writeFileSync(path, JSON.stringify(scope(['janus'], { start: '2026-12-04T01:20:12Z' })))
  const second = await tick({ scopePath: path, writer: WRITER, log: (l: string) => lines.push(l), listIssues, closeIssue })

  assert.deepEqual(second.closed, [], 'the second tick re-read the scope instead of reusing the first')
  assert.match(lines.join('\n'), /scope: janus \(freeze /, 'and it printed the list it actually used')
})

test('a tick that cannot read or parse the scope closes nothing and reports the read failure', async () => {
  const path = scopeFile('{"start": "2026-12-04T01:20:12Z", "repos": [')
  const lines: string[] = []
  const closed: string[] = []
  let listed = false

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: (line: string) => lines.push(line),
    listIssues: async () => {
      listed = true
      return [issue(9, 'fledge', '2026-12-04T02:00:00Z')]
    },
    closeIssue: async ({ repo, number }: { repo: string; number: number }) => {
      closed.push(`${repo}#${number}`)
    },
  })

  assert.deepEqual(result.closed, [])
  assert.deepEqual(closed, [], 'a malformed file is not "everything is frozen"')
  assert.equal(listed, false, 'an unreadable scope queries nothing, so no list exists to act on')
  assert.ok(result.error, 'the tick reports why it could not act')
  assert.match(lines.join('\n'), /scope unreadable/, 'and logs the failure instead of a scope line')
})

// F3 of review 6245677812: the fetcher used to read and parse the file a second
// time, outside the tick's error path, so the list it queried could differ from
// the list the tick logged. It now receives that parsed scope and nothing else.
test('the fetcher receives the tick\'s parsed scope, so it queries the list that was logged', async () => {
  const path = scopeFile(scope(['fledge', 'janus']))
  let seen: { start?: string; repos?: string[] } | undefined

  await tick({
    scopePath: path,
    writer: WRITER,
    log: () => {},
    listIssues: async (parsed: { start: string; repos: string[] }) => {
      seen = parsed
      return []
    },
    closeIssue: async () => {},
  })

  assert.deepEqual(seen, { start: '2026-12-04T01:20:12Z', end: '2026-12-05T01:20:12Z', repos: ['fledge', 'janus'] })
})

// F2 of review 6245677812: `#42` exists in every repository. Keying the close by
// number alone gave beta#42 two closings and left alpha#42 untouched.
test('two repositories with the same issue number each close their own card', async () => {
  const path = scopeFile(scope(['alpha', 'beta']))
  const closed: string[] = []

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: () => {},
    listIssues: async () => [
      issue(42, 'alpha', '2026-12-04T02:00:00Z'),
      issue(42, 'beta', '2026-12-04T02:00:00Z'),
    ],
    closeIssue: async ({ repo, number }: { repo: string; number: number }) => {
      closed.push(`${repo}#${number}`)
    },
  })

  assert.deepEqual(closed, ['alpha#42', 'beta#42'], 'each card is closed once, in its own repository')
  assert.deepEqual(result.closed, ['alpha#42', 'beta#42'])
})

// F5 of review 6245677812: the comment asserted a writer that need not be the
// account posting it. The attribution now comes from the caller's identity.
test('the close comment attributes the account that posts it, not a hardcoded bot', async () => {
  const path = scopeFile(scope(['fledge']))
  const comments: string[] = []

  await tick({
    scopePath: path,
    writer: 'HugoXK-bot',
    log: () => {},
    listIssues: async () => [issue(11, 'fledge', '2026-12-04T02:00:00Z')],
    closeIssue: async ({ comment }: { comment: string }) => {
      comments.push(comment)
    },
  })

  assert.match(comments[0] ?? '', /^Written-by: HugoXK-bot$/m, 'the comment names the posting account')
  assert.doesNotMatch(comments[0] ?? '', /Fledge Platform Dev-1/, 'and never asserts a bot that did not post it')
})

test('a tick without a known writer refuses before it reads or closes anything', async () => {
  let read = false
  await assert.rejects(
    () =>
      tick({
        scopePath: '/nonexistent/freeze.json',
        writer: '',
        listIssues: async () => {
          read = true
          return []
        },
        closeIssue: async () => {},
      }),
    /writer/,
  )
  assert.equal(read, false)
})

// F1 of review 6245677812: `PATCH /issues/{n}` treats `labels` as the whole set,
// so the old close silently stripped `bug`/`area:`/`priority:` from a legal card.
test('closing a card adds the freeze label instead of replacing the label set', async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = []
  const call = async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, body: (body ?? {}) as Record<string, unknown> })
    return { ok: true, status: 200 }
  }

  await closeFrozenIssue({ call, owner: 'HugoXK', repo: 'fledge', number: 42, comment: 'closed' })

  assert.deepEqual(
    calls.map((entry) => `${entry.method} ${entry.path}`),
    [
      'POST /repos/HugoXK/fledge/issues/42/comments',
      'POST /repos/HugoXK/fledge/issues/42/labels',
      'PATCH /repos/HugoXK/fledge/issues/42',
    ],
  )
  const labelWrite = calls.find((entry) => entry.path.endsWith('/labels'))
  assert.deepEqual(labelWrite?.body, { labels: ['freeze:new-issue'] }, 'POST /labels adds to the set instead of replacing it')
  const closeWrite = calls.find((entry) => entry.method === 'PATCH')
  assert.deepEqual(
    Object.keys(closeWrite?.body ?? {}).sort(),
    ['state', 'state_reason'],
    'the close carries no `labels` key, which would replace the whole set',
  )
})

test('a failed label write aborts the close, leaving a labelled open card instead of an unlabelled closed one', async () => {
  const calls: string[] = []
  const call = async (method: string, path: string) => {
    calls.push(`${method} ${path}`)
    if (path.endsWith('/labels')) return { ok: false, status: 500 }
    return { ok: true, status: 200 }
  }

  await assert.rejects(
    () => closeFrozenIssue({ call, owner: 'HugoXK', repo: 'fledge', number: 42, comment: 'closed' }),
    /labelling fledge#42 failed with HTTP 500/,
  )
  assert.equal(calls.some((entry) => entry.startsWith('PATCH ')), false, 'no close is attempted after a failed label')
})

// F4 of review 6245677812: the search read was capped at one page, so a repo
// with more than 100 candidates in the window was silently truncated.
test('the list reader follows a full page instead of treating it as the end', async () => {
  const paths: string[] = []
  const call = async (method: string, path: string) => {
    paths.push(`${method} ${path}`)
    const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? '1')
    const items = page === 1
      ? Array.from({ length: 100 }, (_, index) => ({ number: index + 1, created_at: '2026-12-04T02:00:00Z' }))
      : [{ number: 101, created_at: '2026-12-04T02:00:00Z' }]
    return { ok: true, status: 200, json: async () => ({ items }) }
  }

  const items = await listScopedIssues({
    call,
    owner: 'HugoXK',
    scope: { start: '2026-12-04T01:20:12Z', end: null, repos: ['fledge'] },
    pageSize: 100,
    maxPages: 5,
  })

  assert.equal(paths.length, 2, 'a full first page is followed by a second request')
  assert.match(paths[1] ?? '', /page=2/, 'and the second request asks for page 2')
  assert.equal(items.length, 101, 'both pages reach the tick')
})

test('a list that fills the last page it may read refuses instead of acting on a truncated read', async () => {
  const call = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ items: Array.from({ length: 2 }, (_, index) => ({ number: index + 1 })) }),
  })

  await assert.rejects(
    () =>
      listScopedIssues({
        call,
        owner: 'HugoXK',
        scope: { start: '2026-12-04T01:20:12Z', end: null, repos: ['fledge'] },
        pageSize: 2,
        maxPages: 2,
      }),
    /refusing to act on a truncated read/,
  )
})
