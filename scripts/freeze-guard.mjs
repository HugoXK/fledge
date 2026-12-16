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

import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const FREEZE_LABEL = 'freeze:new-issue'

// GitHub's search endpoint answers at most 1000 results, 100 per page. Reading
// fewer pages than the list has is the "a short read is not the end" class
// (#1755, #1756): a truncated read would leave in-scope cards open silently, so
// the last allowed page is checked instead of assumed to be the end.
const SEARCH_PAGE_SIZE = 100
const SEARCH_MAX_PAGES = 10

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
  // `end` says when the freeze lifts, and every close this guard writes claims
  // the card was opened under a live freeze. A value that is not a date, or one
  // that ends before it starts, cannot support that claim, so it is a read
  // failure like a missing `start`. A missing `end` is the open-ended form the
  // earlier guard already accepted, and it parses to `null` below.
  if (end !== undefined && end !== null) {
    if (typeof end !== 'string' || Number.isNaN(Date.parse(end)) || Date.parse(end) < Date.parse(start)) {
      throw new Error(`${path} has no usable end; nothing was closed`)
    }
  }
  if (!Array.isArray(repos) || repos.some((repo) => typeof repo !== 'string')) {
    throw new Error(`${path} has no usable repo list; nothing was closed`)
  }
  // A file that names one repo twice would query it twice, and the second close
  // would comment a second time on an already-closed card.
  return { start, end: typeof end === 'string' ? end : null, repos: [...new Set(repos)] }
}

// #1486: the scope line is printed before any close and repeated in the close
// comment, so the record answers "which list was this tick reading?" without a
// second read of a file that may have changed since.
export function scopeLine(scope) {
  const repos = scope.repos.length === 0 ? '(none)' : scope.repos.join(', ')
  return `scope: ${repos} (freeze ${scope.start} -> ${scope.end ?? 'open'})`
}

// Issue numbers are per repository, so every result and every write is named
// `${repo}#${number}`: with an open `#42` in `alpha` and in `beta`, a bare
// number would close one twice and the other never.
function nameOf(repo, number) {
  return `${repo}#${number}`
}

export async function tick({ scopePath, listIssues, closeIssue, writer, log = () => {}, now = () => new Date() }) {
  // The comment names the account that actually posts it. A hardcoded bot name
  // would be a claim about an identity the cron may not use, so an unknown
  // writer refuses before any read rather than writing a false attribution.
  if (typeof writer !== 'string' || writer.trim() === '') {
    throw new Error('tick needs the account that posts the close comment (writer)')
  }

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
  // A window that has already closed is not "nothing is frozen": it names a
  // period, and a close can only be honest while that period is live. Once
  // `now` reaches `end`, no card can have been opened under this freeze, so the
  // tick refuses before it queries and says why (#1770's F1: the state file on
  // 2026-12-09 named a window that had closed on 2026-12-04, and the guard was
  // one repointed cron entry away from closing every issue opened since).
  const endedAt = scope.end === null ? null : Date.parse(scope.end)
  if (endedAt !== null && now().getTime() >= endedAt) {
    log(`freeze window ${scope.start} -> ${scope.end} ended; nothing was closed`)
    return { scope, closed: [], error: null }
  }

  const closed = []
  // The fetcher gets the scope this tick parsed and logged, so the list it
  // queries is the list printed above, even if the file changes mid-tick.
  for (const item of await listIssues(scope)) {
    const repo = item?.repository?.name
    if (typeof repo !== 'string' || !scope.repos.includes(repo)) continue
    const createdAt = Date.parse(item.created_at)
    // #1906: the search is `created:>=${scope.start}`, so the start instant is
    // inside the live window; only a strictly earlier creation is left open.
    if (Number.isNaN(createdAt) || createdAt < startedAt) continue
    await closeIssue({
      repo,
      number: item.number,
      comment:
        `Closed by the freeze guard: \`${repo}\` was frozen when this issue was opened, so no new issues ${line}.\n\n` +
        `Label: \`${FREEZE_LABEL}\`. The scope line above is the list this tick read, not a list read earlier.\n\n` +
        `Written-by: ${writer}`,
    })
    closed.push(nameOf(repo, item.number))
  }
  log(`closed ${closed.length} new issue(s) at ${now().toISOString()}`)
  return { scope, closed, error: null }
}

// One close, three writes, and the last two must not be merged into one call:
// `PATCH /issues/{n}` treats `labels` as the whole set, so sending the freeze
// label there would strip `bug`/`area:`/`priority:` from a card this guard only
// meant to annotate (#1486's card still had to be reopened by hand).
//
// The order is comment, then label, then close, and it is only partly
// recoverable: a failure after the comment leaves the card open, so the next tick
// comments on it a second time before it closes. The alternative — label first,
// then comment, then close — fails the other way, leaving a labelled card whose
// record does not say why. The guard does not read a card's comments to skip one
// it already annotated, so that duplicate comment is the cost of never closing a
// card without a record of why.
export async function closeFrozenIssue({ call, owner, repo, number, comment, label = FREEZE_LABEL }) {
  const target = `/repos/${owner}/${repo}/issues/${number}`
  const posted = await call('POST', `${target}/comments`, { body: comment })
  if (!posted.ok) throw new Error(`commenting on ${nameOf(repo, number)} failed with HTTP ${posted.status}`)
  const labelled = await call('POST', `${target}/labels`, { labels: [label] })
  if (!labelled.ok) throw new Error(`labelling ${nameOf(repo, number)} failed with HTTP ${labelled.status}`)
  const closed = await call('PATCH', target, { state: 'closed', state_reason: 'not_planned' })
  if (!closed.ok) throw new Error(`closing ${nameOf(repo, number)} failed with HTTP ${closed.status}`)
}

// Every open card in the scope's repos created at or after the freeze began, read
// page by page. A page that is full is not the end of the list: the search
// endpoint pages its results, and acting on page 1 alone would leave the rest
// silently open. `pageSize`/`maxPages` are arguments so a test can pin both
// halves without a 1000-card fixture.
export async function listScopedIssues({ call, owner, scope, pageSize = SEARCH_PAGE_SIZE, maxPages = SEARCH_MAX_PAGES }) {
  const out = []
  for (const repo of scope.repos) {
    const query = encodeURIComponent(`repo:${owner}/${repo} is:issue state:open created:>=${scope.start}`)
    for (let page = 1; page <= maxPages; page += 1) {
      const answer = await call('GET', `/search/issues?q=${query}&per_page=${pageSize}&page=${page}`)
      if (!answer.ok) throw new Error(`listing ${repo} failed with HTTP ${answer.status}`)
      const body = await answer.json()
      const batch = Array.isArray(body.items) ? body.items : []
      for (const item of batch) {
        out.push({ number: item.number, repository: { name: repo }, created_at: item.created_at })
      }
      if (batch.length < pageSize) break
      if (page === maxPages) {
        throw new Error(`listing ${repo} read ${maxPages} pages and did not reach the end; refusing to act on a truncated read`)
      }
    }
  }
  return out
}

// CLI, for the cron tick. The scope file is the argument, so the entry that runs
// this can be repointed without a deploy:
//
//   GITHUB_TOKEN=… node scripts/freeze-guard.mjs --scope /path/to/freeze.json
//   node scripts/freeze-guard.mjs --scope /path/to/freeze.json --dry-run
//
// Exit 0 when the tick ran (whatever it closed), 1 when it could not read its
// scope, 2 on a bad invocation, 3 on an API or configuration failure. A dry run
// reads and prints the scope, and calls no write.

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

  // The attribution in the comment is the token's own account, read from the
  // API: the cron may run as any identity, and a comment must not claim one it
  // did not use.
  const me = await call('GET', '/user')
  if (!me.ok) throw new Error(`reading the posting account failed with HTTP ${me.status}`)
  const writer = String((await me.json()).login ?? '')
  if (writer === '') throw new Error('the token names no account to attribute the close comment to')

  const result = await tick({
    scopePath,
    writer,
    log: (line) => console.log(line),
    listIssues: (scope) => listScopedIssues({ call, owner, scope }),
    closeIssue: async ({ repo, number, comment }) => {
      if (dryRun) {
        console.log(`dry-run: would close ${nameOf(repo, number)}`)
        return
      }
      await closeFrozenIssue({ call, owner, repo, number, comment })
    },
  })
  return result.error === null ? 0 : 1
}

// Node resolves a module's real path, so `import.meta.url` is the target of a
// symlink and a percent-encoded URL: comparing it with a hand-built
// `file://${argv[1]}` stops matching when the path has a space or is reached
// through a symlink, and the guard would exit 0 having done nothing. Both sides
// are compared as real paths, which is the one form the URL escaping and the
// symlink cannot change.
function isEntryPoint(argvPath) {
  if (argvPath === undefined) return false
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`freeze-guard: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(3)
    },
  )
}
