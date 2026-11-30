import test from 'node:test'
import assert from 'node:assert/strict'
import { configureOtel, endSpan, jobTraceId, otlpPayload, startSpan } from '../src/lib/otel.js'

test('otel is a no-op without an endpoint and builds an OTLP payload when sampled', () => {
  configureOtel({ endpoint: '' })
  const off = startSpan('x', { a: 1 })
  assert.equal(off.sampled, false)
  endSpan(off)

  configureOtel({ endpoint: 'http://127.0.0.1:4318' })
  const span = startSpan('job.enqueue', { kind: 'iterate' })
  endSpan(span, 'OK')
  const payload = otlpPayload([{ ...span, endedAt: span.startedAt + 10, status: 'OK' }]) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }> }
  assert.equal(payload.resourceSpans[0]?.scopeSpans[0]?.spans.length, 1)
  configureOtel({ endpoint: '' })
})

// ADR 0034: the bridge and the callback join a job's trace from the job id they
// already hold, without importing this module and without a schema column, so the
// value is a contract. The literal is sha256("fledge:job:job_1")[0:32], printed
// rather than recomputed here so an independent implementation is what is pinned.
test('a job trace id is the digest of its job id, which another process can compute', () => {
  assert.equal(jobTraceId('job_1'), '810ea56ff364fdbb9da7cc1768d0e6ac')
  assert.match(jobTraceId('job_1'), /^[0-9a-f]{32}$/)
  assert.notEqual(jobTraceId('job_1'), jobTraceId('job_2'))
})
