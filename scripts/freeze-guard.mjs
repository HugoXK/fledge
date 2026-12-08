#!/usr/bin/env node
// The freeze guard: close an issue opened while its repository was frozen.
//
// #1491: the guard that ran before this file acted on a scope it had read in an
// earlier tick. `#1486` was opened at 16:36:10Z, `fledge` had already left
// `state/freeze.json` at 16:21:38Z, and the guard closed it at 16:40:09Z citing a
// freeze end as if the repo were still in scope. The comment named no repo list,
// so nothing in the record showed which snapshot produced the close.
//
// The two behaviours that make that unreadable-again follow from one rule: the
// scope belongs to the tick, not to the process. `tick()` reads and parses the
// file itself, prints the list it read, and closes only cards whose repository
// is in that same list. A caller may run `tick()` a thousand times in one
// process and never see a cached scope.

import { readFileSync } from 'node:fs'

const LABEL = 'freeze:new-issue'

function parseScope(text, path) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${path} is not valid JSON (${message}); nothing was closed`)
  }
  const start = parsed?.start
  const end = parsed?.end
  const repos = parsed?.repos
  if (typeof start !== 'string' || Number.isNaN(Date.parse(start))) {
    throw new Error(`${path} has no usable start; nothing was closed`)
  }
  if (!Array.isArray(repos) || repos.some((repo) => typeof repo !== 'string')) {
    throw new Error(`${path} has no usable repo list; nothing was closed`)
  }
  return { start, end: typeof end === 'string' ? end : null, repos }
}

// #1486: the scope line is printed before any close and repeated in the close
// comment, so the record answers "which list was this tick reading?" without a
// second read of a file that may have changed since.
export function scopeLine(scope) {
  const repos = scope.repos.length === 0 ? '(none)' : scope.repos.join(', ')
  return `scope: ${repos} (freeze ${scope.start} -> ${scope.end ?? 'open'})`
}

export async function tick({ scopePath, listIssues, closeIssue, log = () => {}, now = () => new Date() }) {
  let scope
  try {
    scope = parseScope(readFileSync(scopePath, 'utf8'), scopePath)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // A malformed file is not "everything is frozen": closing nothing and
    // saying so is the only reading that cannot destroy a legal card.
    log(`scope unreadable: ${message}`)
    return { scope: null, closed: [], error: message }
  }

  const line = scopeLine(scope)
  log(line)

  const startedAt = Date.parse(scope.start)
  const closed = []
  for (const item of await listIssues()) {
    const repo = item?.repository?.name
    if (typeof repo !== 'string' || !scope.repos.includes(repo)) continue
    const createdAt = Date.parse(item.created_at)
    if (Number.isNaN(createdAt) || createdAt <= startedAt) continue
    const number = item.number
    await closeIssue(
      number,
      `Closed by the freeze guard: \`${repo}\` was frozen when this issue was opened, so no new issues ${line}.\n\n` +
        `Label: \`${LABEL}\`. The scope line above is the list this tick read, not a list read earlier.\n\n` +
        `Written-by: Fledge Platform Dev-1`,
    )
    closed.push(number)
  }
  log(`closed ${closed.length} new issue(s) at ${now().toISOString()}`)
  return { scope, closed, error: null }
}

// CLI, for the cron tick. The scope file is the argument, so the entry that runs
// this can be repointed without a deploy:
//
//   GITHUB_TOKEN=… node scripts/freeze-guard.mjs --scope /path/to/freeze.json
//   node scripts/freeze-guard.mjs --scope /path/to/freeze.json --dry-run
//
// Exit 0 when the tick ran (whatever it closed), 1 when it could not read its
// scope, 2 on a bad invocation. A dry run reads and prints the scope, and calls
// no write.

async function main(argv) {
  const at = argv.indexOf('--scope')
  const scopePath = at === -1 ? undefined : argv[at + 1]
  const dryRun = argv.includes('--dry-run')
  if (scopePath === undefined || scopePath.startsWith('--')) {
    console.error('usage: node scripts/freeze-guard.mjs --scope <freeze.json> [--dry-run]')
    return 2
  }

  const apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com'
  const token = process.env.GITHUB_TOKEN ?? ''
  const owner = process.env.FREEZE_OWNER ?? 'HugoXK'

  async function call(method, path, body) {
    const answer = await fetch(`${apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'fledge-freeze-guard',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
    return answer
  }

  const where = new Map()
  let scope = null

  const result = await tick({
    scopePath,
    log: (line) => console.log(line),
    listIssues: async () => {
      // Only a repo in the scope is queried at all, and the list is read from
      // the tick's own scope, so a card in a repo that left the file is never
      // even fetched.
      scope = JSON.parse(readFileSync(scopePath, 'utf8'))
      const out = []
      for (const repo of Array.isArray(scope.repos) ? scope.repos : []) {
        const answer = await call('GET', `/search/issues?q=${encodeURIComponent(`repo:${owner}/${repo} is:issue state:open created:>=${scope.start}`)}&per_page=100`)
        if (!answer.ok) throw new Error(`listing ${repo} failed with HTTP ${answer.status}`)
        const body = await answer.json()
        for (const item of Array.isArray(body.items) ? body.items : []) {
          where.set(item.number, repo)
          out.push({ number: item.number, repository: { name: repo }, created_at: item.created_at })
        }
      }
      return out
    },
    closeIssue: async (number, comment) => {
      if (dryRun) {
        console.log(`dry-run: would close #${number}`)
        return
      }
      const repo = where.get(number)
      const posted = await call('POST', `/repos/${owner}/${repo}/issues/${number}/comments`, { body: comment })
      if (!posted.ok) throw new Error(`commenting on #${number} failed with HTTP ${posted.status}`)
      const closed = await call('PATCH', `/repos/${owner}/${repo}/issues/${number}`, {
        state: 'closed',
        state_reason: 'not_planned',
        labels: [LABEL],
      })
      if (!closed.ok) throw new Error(`closing #${number} failed with HTTP ${closed.status}`)
    },
  })
  return result.error === null ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`freeze-guard: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(3)
    },
  )
}
