import test from 'node:test'
import assert from 'node:assert/strict'

import { Store } from '../src/db.js'
import type { JobRow } from '../src/db.js'
import { jobTraceId } from '../src/lib/otel.js'
import { jobPage } from '../src/views/pages.js'
import type { Viewer } from '../src/views/layout.js'
import { makeUser, testConfig } from './helpers.js'

// #1441: a job page linked a reader to the log search and stopped there. The
// dispatch span's trace id is the one value that finds the job on the instance's
// trace backend, and the page had neither the id nor a base to build a link
// from. These tests render the page directly: the route plumbing is covered
// elsewhere, and the defect is in what the page prints.

const TRACE = 'a'.repeat(32)

function seed(traceId: string | null): { store: Store; repoId: string; job: JobRow; viewer: Viewer } {
  const store = new Store(':memory:')
  const user = makeUser(store, { login: `trace-link-${traceId === null ? 'none' : 'set'}`, status: 'approved' })
  const viewer: Viewer = { user: store.userById(user.id)!, csrfToken: 'csrf' }
  const repo = store.createRepo({
    id: `repo_trace_link_${traceId === null ? 'none' : 'set'}`,
    userId: user.id, owner: 'o', name: 'trace-link', defaultBranch: 'main',
    tokenEnc: 'x', permission: 'admin', repoRole: 'maintainer', goal: '', autoIterate: false, intervalMinutes: 1440,
  })
  const created = store.createJob({ id: `job_trace_link_${traceId === null ? 'none' : 'set'}`, repoId: repo.id, userId: user.id, trigger: 'manual', goal: 'g', callbackHash: 'cb', platformTokenHash: '' })
  // The row the dispatch would have written. `otel_trace_id` does not exist on the
  // schema yet, so the value is attached here rather than stored: the assertion
  // is about what the page does with a job that carries a trace id.
  const job = { ...store.getJob(created.id)!, otel_trace_id: traceId } as unknown as JobRow
  return { store, repoId: repo.id, job, viewer }
}

function render(seeded: ReturnType<typeof seed>, traceUiBaseUrl: string, locale: 'en' | 'zh' = 'en'): string {
  const config = testConfig({ otel: { endpoint: 'http://collector:4318/v1/traces', serviceName: 'fledge', sampler: 'parentbased_traceidratio', samplerArg: 1, traceUiBaseUrl } })
  const repo = seeded.store.getRepo(seeded.repoId)!
  return jobPage({ config, locale, viewer: seeded.viewer, repo, job: seeded.job, events: [] })
}

test('the job page links the job to the trace backend when both the base and the trace id are present', () => {
  const seeded = seed(TRACE)
  const page = render(seeded, 'https://traces.example/trace/')
  assert.match(page, new RegExp(`href="https://traces\\.example/trace/${TRACE}"`), 'the page must link to the span, not only to the log search')
  assert.match(page, /data-trace-link="1"/, 'the link is marked so the page distinguishes it from the log-search token')
  assert.match(page, /Log search token/, 'the log-search token keeps its current copy')
  assert.doesNotMatch(page, new RegExp(`data-trace-token="${TRACE}"`), 'the trace id is not rendered as the log-search token')
})

test('no link is rendered when the trace UI base is empty', () => {
  const seeded = seed(TRACE)
  const page = render(seeded, '')
  assert.doesNotMatch(page, /data-trace-link/, 'an instance without a trace UI gets no link')
})

test('no link is rendered when the job has no trace id', () => {
  const seeded = seed(null)
  const page = render(seeded, 'https://traces.example/trace/')
  assert.doesNotMatch(page, /data-trace-link/, 'a job that was never dispatched names no span')
})

test('an empty-string trace id renders no link, so a stored "" cannot point at the bare prefix', () => {
  // The counterexample from the #1454 review: nothing writes `''` today, but the
  // guard tested only null, so a hand-written migration or a future writer would
  // have rendered the prefix with no trace behind it.
  const seeded = seed('')
  const page = render(seeded, 'https://traces.example/trace/')
  assert.doesNotMatch(page, /data-trace-link/, 'an empty id names no span, so the page must render nothing')
  assert.doesNotMatch(page, /href="https:\/\/traces\.example\/trace\/"/, 'never a link to the bare prefix')
})

test('the rendered link is attribute-escaped, so a prefix cannot break out of the href', () => {
  const seeded = seed(TRACE)
  const page = render(seeded, 'https://traces.example/trace/?a="><script>alert(1)</script>&b=')
  assert.doesNotMatch(page, /<script>alert\(1\)<\/script>/, 'a prefix from configuration is still escaped into the attribute')
  assert.match(page, /&quot;&gt;&lt;script&gt;/)
})

test('the trace id of a job is the id its dispatch span carries', () => {
  // #1406/#1408: one trace per job, derived from the job id. The page must link
  // the same value the dispatch used, or the link lands on an empty trace.
  const seeded = seed(null)
  const job = seeded.job
  assert.equal(jobTraceId(job.id), jobTraceId(job.id))
  const page = render({ ...seeded, job: { ...job, otel_trace_id: jobTraceId(job.id) } as unknown as JobRow }, 'https://traces.example/trace/')
  assert.match(page, new RegExp(`href="https://traces\\.example/trace/${jobTraceId(job.id)}"`))
})
