import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { json, readBody, startFakeServer } from './helpers.js'

import {
  commentDecision,
  decisionText,
  headMoveDecision,
  isMaintainer,
  MAINTAINER_REQUEST_REASON,
  openRequestAt,
  parseReason,
  policyReviewer,
  reportLine,
  rerunAllowed,
} from '../scripts/lib/rereview.mjs'

// #1274: a change request has no re-review trigger. The decision is a pure
// function of the pull request's refs and thread, so the six shapes the card
// names are asserted as exact strings, and the same strings are what the workflow
// log prints.

const OLD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)

function changes(sha: string, at = '2026-11-28T05:24:14Z') {
  return { state: 'CHANGES_REQUESTED', commit_id: sha, submitted_at: at }
}

function approved(sha: string, at = '2026-11-28T07:30:00Z') {
  return { state: 'APPROVED', commit_id: sha, submitted_at: at }
}

function botRequest(head: string, at = '2026-11-28T07:00:00Z') {
  return {
    user: { login: 'github-actions[bot]', type: 'Bot' },
    body: `Written-by: Fledge Platform Dev-1\n\nRe-review: the arch ratchet finding is fixed — head ${head}`,
    created_at: at,
  }
}

test('a head move after a change request asks for one re-review', () => {
  const decision = headMoveDecision({ head: NEW, reviews: [changes(OLD)], hasOpenRequest: false })
  assert.equal(decision.kind, 'request')
  assert.equal(decision.code, 'head-moved')
  assert.equal(decisionText(decision), `request head=${NEW}`)
})

test('a maintainer Re-review comment asks at the unchanged head', () => {
  const decision = commentDecision({
    head: NEW,
    association: 'OWNER',
    body: `Re-review: the lint finding is fixed — head ${NEW}`,
    hasOpenRequest: false,
  })
  assert.equal(decision.kind, 'request')
  assert.equal(decision.code, 'maintainer-request')
  assert.equal(decisionText(decision), `request head=${NEW}`)
})

test('a Re-review comment with an empty reason is refused by name', () => {
  const decision = commentDecision({ head: NEW, association: 'MEMBER', body: 'Re-review:   ', hasOpenRequest: false })
  assert.equal(decision.kind, 'refused')
  assert.equal(decision.code, 'no-reason')
  assert.equal(decisionText(decision), 'refused: no reason')
})

test('a comment from someone who is not a maintainer is refused by name', () => {
  const decision = commentDecision({ head: NEW, association: 'NONE', body: `Re-review: please — head ${NEW}`, hasOpenRequest: false })
  assert.equal(decision.kind, 'refused')
  assert.equal(decision.code, 'not-a-maintainer')
  assert.equal(decisionText(decision), 'refused: not a maintainer')
})

test('a second request at the same head is a no-op, not a second conclusion', () => {
  const decision = headMoveDecision({ head: NEW, reviews: [changes(OLD)], hasOpenRequest: true })
  assert.equal(decision.kind, 'no-op')
  assert.equal(decision.code, 'open-request')
  assert.equal(decisionText(decision), `no-op: open request at ${NEW}`)
})

test('a head move with no change request at its base is a no-op', () => {
  const decision = headMoveDecision({ head: NEW, reviews: [], hasOpenRequest: false })
  assert.equal(decision.kind, 'no-op')
  assert.equal(decision.code, 'no-change-request')
  assert.equal(decisionText(decision), 'no-op: no change request')
})

test('a verdict at the head answers the request, so the next trigger asks again', () => {
  assert.equal(openRequestAt([botRequest(NEW)], [approved(NEW)], NEW), null)
  assert.equal(openRequestAt([botRequest(NEW)], [], NEW), NEW)
})

test('a COMMENTED review does not answer: only a verdict state closes a request', () => {
  const codeql = { user: { login: 'github-advanced-security[bot]', type: 'Bot' }, state: 'COMMENTED', commit_id: NEW, submitted_at: '2026-11-28T09:00:00Z' }
  const inlineOnly = { user: { login: 'HugoXK', type: 'User' }, state: 'COMMENTED', commit_id: NEW, submitted_at: '2026-11-28T09:00:00Z' }
  assert.equal(openRequestAt([botRequest(NEW)], [codeql], NEW), NEW)
  assert.equal(openRequestAt([botRequest(NEW)], [inlineOnly], NEW), NEW)
  assert.equal(openRequestAt([botRequest(NEW)], [codeql, approved(NEW, '2026-11-28T09:30:00Z')], NEW), null)
})

test('a change request already at the head is a no head move, not a new request', () => {
  const decision = headMoveDecision({ head: NEW, reviews: [changes(NEW)], hasOpenRequest: false })
  assert.equal(decision.kind, 'no-op')
  assert.equal(decision.code, 'no-head-move')
  assert.equal(decisionText(decision), 'no-op: no head move')
})

test('the marker is accepted on its own line anywhere in the body, as the workflow guard accepts it', () => {
  const body = `Written-by: HugoXK\n\ncontext first\nRe-review: the blocker is fixed — head ${NEW}`
  assert.equal(parseReason(body), 'the blocker is fixed')
  const decision = commentDecision({ head: NEW, association: 'OWNER', body, hasOpenRequest: false })
  assert.equal(decisionText(decision), `request head=${NEW}`)
})

test('only the bot request comment opens a request; a person typing the word does not', () => {
  const human = { user: { login: 'HugoXK', type: 'User' }, body: `Re-review: looks fine — head ${NEW}`, created_at: '2026-11-28T07:00:00Z' }
  assert.equal(openRequestAt([human], [], NEW), null)
})

test('the reason is the marker line without its prefix, and a bare marker has none', () => {
  assert.equal(parseReason(`Written-by: X\n\nRe-review: the blocker is fixed — head ${NEW}`), 'the blocker is fixed')
  assert.equal(parseReason('Re-review:'), null)
  assert.equal(parseReason('no marker here'), null)
  assert.equal(isMaintainer('COLLABORATOR'), true)
  assert.equal(isMaintainer('CONTRIBUTOR'), false)
})

test('the workflow guard and the library accept the same marker contract', () => {
  const workflow = readFileSync(new URL('../.github/workflows/rereview.yml', import.meta.url), 'utf8')
  assert.ok(workflow.includes("contains(github.event.comment.body, 'Re-review:')"), 'the workflow guard must use the same marker contract as scripts/lib/rereview.mjs')
  assert.equal(workflow.includes('startsWith(github.event.comment.body'), false, 'the workflow guard must not require the marker on the first line: the library accepts it on its own line')
})

test('the re-run ceiling is one re-run: attempt 1 only, attempt 2 and above are not re-run', () => {
  assert.equal(rerunAllowed(1), true)
  assert.equal(rerunAllowed(2), false)
  assert.equal(rerunAllowed(3), false)
  assert.equal(rerunAllowed(0), false)
  assert.equal(rerunAllowed(Number.NaN), false)
})


test('the reviewer comes from the base policy through the contents API, not the worktree', async () => {
  const calls: string[] = []
  const api = async (path: string) => {
    calls.push(path)
    return { encoding: 'base64', content: Buffer.from(JSON.stringify({ requiredPass: 'HugoXK-bot' }), 'utf8').toString('base64') }
  }
  const reviewer = await policyReviewer({ api, repo: 'HugoXK/fledge', ref: 'a'.repeat(40) })
  assert.equal(reviewer, 'HugoXK-bot')
  assert.equal(calls.length, 1)
  assert.ok(calls[0]?.includes('/contents/.github/agent/review-policy.json?ref=' + 'a'.repeat(40)))
})

test('an unreadable policy fails closed before any write', async () => {
  await assert.rejects(
    policyReviewer({ api: async () => ({ encoding: 'none' }), repo: 'x/y', ref: 'main' }),
    /not readable through the contents API/,
  )
  await assert.rejects(
    policyReviewer({ api: async () => ({ encoding: 'base64', content: Buffer.from('{"requiredPass":""}').toString('base64') }), repo: 'x/y', ref: 'main' }),
    /names no requiredPass/,
  )
})

test('the entrypoint no longer reads the policy from the worktree', () => {
  const source = readFileSync(new URL('../scripts/rereview.mjs', import.meta.url), 'utf8')
  assert.equal(
    source.includes('readFileSync'),
    false,
    'scripts/rereview.mjs must not read a file into the outbound request: that is the js/file-access-to-http flow of alert 190',
  )
  assert.ok(source.includes('policyReviewer'), 'the reviewer must come from the contents-API reader in scripts/lib/rereview.mjs')
})

test('the dry-run line names the pull request, the head and the decision', () => {
  const decision = headMoveDecision({ head: NEW, reviews: [changes(OLD)], hasOpenRequest: false })
  assert.equal(reportLine({ number: 7, head: NEW, decision }), `PR 7 head=${NEW} decision=request reason=head-moved`)
})

// #1357: the event file is not a source for the outbound request. The reason in
// the posted comment is a constant, so no substring of `event.comment.body` can
// reach the HTTP body — the flow that kept alert 190 open after #1346.
test('the issue-comment lane never puts the event body into the outbound request', async () => {
  const execFileAsync = promisify(execFile)
  const sentinel = 'SENTINEL-EVENT-BODY-MUST-NOT-LEAVE-THE-RUNNER'
  const posts: string[] = []
  const github = await startFakeServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'POST' && url.pathname === '/repos/o/r/issues/1/comments') {
      posts.push((await readBody(request)).toString())
      json(response, 201, { id: 42 })
      return
    }
    if (request.method === 'GET' && url.pathname === '/repos/o/r/pulls/1') {
      json(response, 200, {
        number: 1,
        state: 'open',
        draft: false,
        head: { sha: NEW, ref: 'fix/event-body', repo: { full_name: 'o/r' } },
        base: { sha: OLD, ref: 'main', repo: { full_name: 'o/r' } },
        requested_reviewers: [],
      })
      return
    }
    if (request.method === 'GET' && url.pathname === '/repos/o/r/pulls/1/reviews') {
      json(response, 200, [])
      return
    }
    if (request.method === 'GET' && url.pathname === '/repos/o/r/issues/1/comments') {
      json(response, 200, [])
      return
    }
    if (request.method === 'GET' && url.pathname === '/repos/o/r/contents/.github/agent/review-policy.json') {
      json(response, 200, { encoding: 'base64', content: Buffer.from(JSON.stringify({ requiredPass: 'HugoXK-bot' }), 'utf8').toString('base64') })
      return
    }
    if (request.method === 'POST' && url.pathname === '/repos/o/r/pulls/1/requested_reviewers') {
      json(response, 201, {})
      return
    }
    if (request.method === 'GET' && url.pathname === '/repos/o/r/actions/runs') {
      json(response, 200, { workflow_runs: [] })
      return
    }
    json(response, 404, { message: `unexpected ${String(request.method)} ${url.pathname}` })
  })
  const dir = mkdtempSync(join(tmpdir(), 'fledge-rereview-event-'))
  const eventPath = join(dir, 'event.json')
  writeFileSync(eventPath, JSON.stringify({
    issue: { number: 1, pull_request: {} },
    comment: { body: `Re-review: ${sentinel} — head ${NEW}`, author_association: 'OWNER' },
  }))
  try {
    const script = fileURLToPath(new URL('../scripts/rereview.mjs', import.meta.url))
    const result = await execFileAsync(process.execPath, [script], {
      env: {
        ...process.env,
        GITHUB_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_API_URL: github.url,
      },
      encoding: 'utf8',
    })
    assert.equal(result.stderr, '', 'the request job exits cleanly')
    assert.equal(posts.length, 1, 'one request comment is posted')
    assert.equal(posts[0]?.includes(sentinel), false, 'event.comment.body must not reach the outbound request body')
    assert.match(posts[0] ?? '', new RegExp(`Re-review: ${MAINTAINER_REQUEST_REASON}`))
  } finally {
    await github.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
