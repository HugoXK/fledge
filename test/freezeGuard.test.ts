// #1486 / #1491: the freeze guard closed a legal card because it acted on a
// scope it had read before the scope changed, and its comment never said which
// repo list it used. These pin the two behaviours that make that impossible to
// repeat silently: the scope is re-read inside every tick, and the tick prints
// the list it acted on before it closes anything.
//
// The review of #1770 found five more ways the close path could write a wrong or
// lossy record; each one has a case below, because none of them made the four
// original shapes fail. A second review added the sixth: `end` was printed but
// never decided whether a close was legal, so a window that had closed days
// earlier still closed cards.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeFrozenIssue, listScopedIssues, tick } from '../scripts/freeze-guard.mjs'

const WRITER = 'HugoXK'

function scopeFile(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'freeze-guard-'))
  const path = join(dir, 'freeze.json')
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  return path
}

// The default window ends far in the future: a tick refuses once its injected
// `now` reaches `end`, so a fixture with a 2026 end would test the refusal under
// today's clock instead of the close. The cases that care about the window pass
// their own `end` and `now`.
const scope = (repos: string[], extra: Record<string, unknown> = {}) => ({
  start: '2026-12-04T01:20:12Z',
  end: '2099-01-01T00:00:00Z',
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
    /scope: fledge \(freeze 2026-12-04T01:20:12Z -> 2099-01-01T00:00:00Z\)/,
    'the tick prints the scope it acted on before it closes anything',
  )
  assert.match(closed[0]?.comment ?? '', /scope: fledge \(freeze /, 'the close comment carries the same scope line')
  assert.match(closed[0]?.comment ?? '', /freeze:new-issue/, 'the close comment names the label it applied')
})

// F1 of review 6266969647: `tick()` read `scope.end` for the scope line and for
// nothing else, so a window that had already closed still drove closes. The
// state file on 2026-12-09 named a window that ended on 2026-12-04 and four
// repositories it still listed; the next tick would have closed every issue
// opened in them since 2026-12-01, each comment asserting a live freeze.
test('a tick whose window already ended closes nothing and says so', async () => {
  const path = scopeFile(scope(['fledge'], { end: '2026-12-05T01:20:12Z' }))
  const lines: string[] = []
  const closed: string[] = []
  let listed = false

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: (line: string) => lines.push(line),
    now: () => new Date('2026-12-06T00:00:00Z'),
    listIssues: async () => {
      listed = true
      return [issue(9, 'fledge', '2026-12-04T02:00:00Z')]
    },
    closeIssue: async ({ repo, number }: { repo: string; number: number }) => {
      closed.push(`${repo}#${number}`)
    },
  })

  assert.deepEqual(result.closed, [], 'a card opened after an ended window was not opened under a live freeze')
  assert.deepEqual(closed, [], 'closeIssue is never called once the window has ended')
  assert.equal(listed, false, 'the tick does not even query issues for a window that already ended')
  assert.equal(result.error, null, 'an ended window is a normal state, not a read failure')
  assert.match(lines.join('\n'), /ended; nothing was closed/, 'and the log says why nothing was closed')
})

// F1 of the same review: `parseScope` validated `start` and stored `end` as an
// opaque string, so a file whose `end` was not a date still drove a close.
test('a scope whose end is not a date closes nothing and reports the unreadable scope', async () => {
  const path = scopeFile(scope(['fledge'], { end: 'not-a-date' }))
  const lines: string[] = []
  const closed: string[] = []
  let listed = false

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: (line: string) => lines.push(line),
    listIssues: async () => {
      listed = true
      return [issue(10, 'fledge', '2026-12-04T02:00:00Z')]
    },
    closeIssue: async ({ repo, number }: { repo: string; number: number }) => {
      closed.push(`${repo}#${number}`)
    },
  })

  assert.ok(result.error, 'an `end` that is not a date is a read failure, not "still frozen"')
  assert.equal(result.scope, null)
  assert.deepEqual(result.closed, [])
  assert.deepEqual(closed, [], 'no card is closed from a scope whose window cannot be read')
  assert.equal(listed, false)
  assert.match(lines.join('\n'), /scope unreadable: .*has no usable end/)
})

test('a window that ends before it starts closes nothing', async () => {
  const path = scopeFile(scope(['fledge'], { end: '2026-12-03T01:20:12Z' }))
  const lines: string[] = []
  const closed: string[] = []

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: (line: string) => lines.push(line),
    listIssues: async () => [issue(11, 'fledge', '2026-12-04T02:00:00Z')],
    closeIssue: async ({ repo, number }: { repo: string; number: number }) => {
      closed.push(`${repo}#${number}`)
    },
  })

  assert.ok(result.error, 'a window that ends before it starts cannot say when the freeze lifted')
  assert.deepEqual(closed, [])
  assert.match(lines.join('\n'), /has no usable end/)
})

// The other half of F1: the fix must not turn the guard off. A window that has
// not ended still closes the card it was opened to catch.
test('a window that has not ended still closes an in-scope card', async () => {
  const path = scopeFile(scope(['fledge'], { end: '2026-12-05T01:20:12Z' }))
  const closed: string[] = []

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: () => {},
    now: () => new Date('2026-12-04T02:30:00Z'),
    listIssues: async () => [issue(12, 'fledge', '2026-12-04T02:00:00Z')],
    closeIssue: async ({ repo, number }: { repo: string; number: number }) => {
      closed.push(`${repo}#${number}`)
    },
  })

  assert.deepEqual(result.closed, ['fledge#12'], 'the guard still closes while the window is live')
  assert.deepEqual(closed, ['fledge#12'])
  assert.equal(result.error, null)
})

// #1906: `listScopedIssues` searches `created:>=${scope.start}`, so the tick's
// close filter has to treat the same instant as inside the window.
test('#1906: a card created exactly at scope.start is closed as inside the live window', async () => {
  const start = '2026-12-04T02:30:00Z'
  const path = scopeFile(scope(['fledge'], { start }))
  const closed: Array<{ repo: string; number: number; comment: string }> = []

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: () => {},
    listIssues: async () => [issue(14, 'fledge', start)],
    closeIssue: async (request: { repo: string; number: number; comment: string }) => {
      closed.push(request)
    },
  })

  assert.deepEqual(result.closed, ['fledge#14'], 'an issue created at scope.start is inside the inclusive window')
  assert.equal(closed.length, 1)
  assert.match(closed[0]?.comment ?? '', /freeze:new-issue/)
  assert.match(closed[0]?.comment ?? '', /scope: fledge/)
})

test('#1906: a card created one millisecond before scope.start stays open', async () => {
  const path = scopeFile(scope(['fledge'], { start: '2026-12-04T02:30:00Z' }))
  const closed: string[] = []

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: () => {},
    listIssues: async () => [issue(15, 'fledge', '2026-12-04T02:29:59.999Z')],
    closeIssue: async ({ repo, number }: { repo: string; number: number }) => {
      closed.push(`${repo}#${number}`)
    },
  })

  assert.deepEqual(result.closed, [])
  assert.deepEqual(closed, [], 'a card opened before the window began is not closed')
})

test('#1906: the search query keeps the inclusive start the tick filter matches', async () => {
  const paths: string[] = []
  const call = async (method: string, path: string) => {
    paths.push(`${method} ${path}`)
    return { ok: true, status: 200, json: async () => ({ items: [] }) }
  }

  await listScopedIssues({
    call,
    owner: 'HugoXK',
    scope: { start: '2026-12-04T02:30:00Z', end: null, repos: ['fledge'] },
  })

  assert.match(decodeURIComponent(paths[0] ?? ''), /created:>=2026-12-04T02:30:00Z/)
})

// The boundary is the instant the window closes: a tick started exactly then is
// already outside it, which is the `>=` half of the rule.
test('the instant a window ends is already outside it', async () => {
  const path = scopeFile(scope(['fledge'], { end: '2026-12-05T01:20:12Z' }))
  const closed: string[] = []

  const result = await tick({
    scopePath: path,
    writer: WRITER,
    log: () => {},
    now: () => new Date('2026-12-05T01:20:12Z'),
    listIssues: async () => [issue(13, 'fledge', '2026-12-04T02:00:00Z')],
    closeIssue: async ({ repo, number }: { repo: string; number: number }) => {
      closed.push(`${repo}#${number}`)
    },
  })

  assert.deepEqual(closed, [], 'a card opened before the window ended is not closed after it did')
  assert.deepEqual(result.closed, [])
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

  assert.deepEqual(seen, { start: '2026-12-04T01:20:12Z', end: '2099-01-01T00:00:00Z', repos: ['fledge', 'janus'] })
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

test('a failed label write aborts the close: the card keeps its comment and stays open, unlabelled', async () => {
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

// The CLI is the half no test above executed, which is how `ci-ok-refresh.mjs`
// shipped a `main()` that called a function it never imported (#1491's review).
// These spawn the real entry point; the API is a loopback server, so nothing
// here touches the network.

const scriptPath = fileURLToPath(new URL('../scripts/freeze-guard.mjs', import.meta.url))

function runCli(args: string[], env: Record<string, string> = {}, path = scriptPath) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [path, ...args], {
      env: { ...process.env, GITHUB_TOKEN: 'test-token', ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

async function fakeApi(scopeStart = '2026-12-04T02:00:00Z') {
  const requests: Array<{ method: string; url: string }> = []
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? '', url: req.url ?? '' })
    const path = req.url ?? ''
    const answer =
      path.startsWith('/user')
        ? { login: 'Fledge Platform Dev-1' }
        : path.startsWith('/search/issues')
          ? {
              items: [
                { number: 7, created_at: scopeStart, title: 'in scope' },
                { number: 8, created_at: '2026-12-01T00:00:00Z', title: 'before the freeze' },
              ],
            }
          : {}
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(answer))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    requests,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('the CLI prints its usage and exits 2 when it has no --scope', async () => {
  const run = await runCli([])
  assert.equal(run.code, 2)
  assert.match(run.stderr, /usage: node scripts\/freeze-guard\.mjs --scope/)
})

// The entry guard used to compare `import.meta.url` with a hand-built
// `file://${path}`, which stops matching when the path has a space or is a
// symlink — the process then exited 0 having done nothing, which a cron entry
// would read as success forever.
test('the CLI reaches main() when its path has a space in it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'freeze-guard-cli-'))
  const spaced = join(dir, 'sp ace')
  mkdirSync(spaced)
  const copy = join(spaced, 'freeze-guard.mjs')
  copyFileSync(scriptPath, copy)
  const run = await runCli([], {}, copy)
  assert.equal(run.code, 2, 'a path with a space still reaches main()')
  assert.match(run.stderr, /usage:/)
})

test('the CLI reaches main() when it is started through a symlink', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'freeze-guard-link-'))
  const link = join(dir, 'freeze-guard-link.mjs')
  symlinkSync(scriptPath, link)
  const run = await runCli([], {}, link)
  assert.equal(run.code, 2, 'a symlinked path still reaches main()')
  assert.match(run.stderr, /usage:/)
})

test('the CLI exits 1 and reports the unreadable scope when the file is missing', async () => {
  const api = await fakeApi()
  try {
    const missing = join(mkdtempSync(join(tmpdir(), 'freeze-guard-missing-')), 'freeze.json')
    const run = await runCli(['--scope', missing], { GITHUB_API_URL: api.base })
    assert.equal(run.code, 1)
    assert.match(run.stdout, /scope unreadable:/)
  } finally {
    await api.close()
  }
})

test('the CLI with --dry-run closes nothing and writes nothing', async () => {
  const api = await fakeApi()
  try {
    const path = scopeFile(scope(['fledge']))
    const run = await runCli(['--scope', path, '--dry-run'], { GITHUB_API_URL: api.base })
    assert.equal(run.code, 0)
    assert.match(run.stdout, /dry-run: would close fledge#7/)
    assert.doesNotMatch(run.stdout, /dry-run: would close fledge#8/, 'a card from before the freeze is not closed')
    assert.deepEqual(
      api.requests.filter((request) => request.method === 'POST' || request.method === 'PATCH'),
      [],
      'a dry run issues no write',
    )
  } finally {
    await api.close()
  }
})
