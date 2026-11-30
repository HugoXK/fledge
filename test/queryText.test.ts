import test from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyRequest } from 'fastify'
import { previewQuery, queryText } from '../src/lib/queryText.js'

// `previewQuery` reads only `request.query`, so a plain object is its whole
// input; the cast is the narrowest way to say that without building an app.
function request(query: unknown): FastifyRequest {
  return { query } as unknown as FastifyRequest
}

// The closed set the preview page reads, in the order the literal is written.
// #1326 slice 1 moved the reader out of `src/app.ts` without changing it, so
// this list is the contract a later edit has to keep: a name added here is a
// query parameter the preview honours, and one left out is not read at all.
const PREVIEW_NAMES = [
  'mode',
  'cron',
  'every',
  'every_amount',
  'every_unit',
  'time',
  'daily_time',
  'weekdays_time',
  'weekly_time',
  'monthly_time',
  'weekday',
  'month_day',
  'timezone',
  'from',
  'start_at',
  'end_at',
  'count',
] as const

test('the preview query reads exactly its closed set of names', () => {
  const supplied = Object.fromEntries(PREVIEW_NAMES.map((name) => [name, `${name}-value`]))
  const parsed = previewQuery(request(supplied))

  assert.deepEqual(Object.keys(parsed), [...PREVIEW_NAMES], 'the literal is the allowlist, and its order is stable')
  for (const name of PREVIEW_NAMES) assert.equal(parsed[name], `${name}-value`, `${name} has to reach the parser`)
})

// #677 created one clock per panel (`<mode>_time`); this is the reason the set
// is a list rather than a loop, and it has to stay a refusal rather than a
// silent copy.
test('a name outside the set never becomes a property of the result', () => {
  const parsed = previewQuery(
    request(JSON.parse('{"mode":"daily","callback":"https://example.invalid","__proto__":"polluted","constructor":"x"}')),
  )

  assert.deepEqual(Object.keys(parsed), [...PREVIEW_NAMES], 'only the allowlisted names are keys')
  assert.equal(Object.hasOwn(parsed, 'callback'), false, 'an unknown query parameter is not copied')
  assert.equal(({} as Record<string, unknown>).polluted, undefined, 'no key can reach the prototype')
})

test('an absent, empty or non-string value is undefined, and a long one is bounded', () => {
  const long = 'x'.repeat(600)
  const parsed = previewQuery(request({ mode: '', cron: 7, every: long, time: null, weekday: ['mon'] }))

  assert.equal(parsed.mode, undefined, 'an empty string is not a choice the page can honour')
  assert.equal(parsed.cron, undefined, 'a number is refused rather than stringified')
  assert.equal(parsed.every, long.slice(0, 500), 'the value keeps the 500-character bound')
  assert.equal(parsed.time, undefined, 'null is refused')
  assert.equal(parsed.weekday, undefined, 'a repeated parameter parses to an array, which the reader refuses')
  assert.equal(previewQuery(request(undefined)).mode, undefined, 'no query at all reads as absent')
})

test('queryText is the same reader the preview reads through', () => {
  assert.equal(queryText(request({ next: '/dashboard' }), 'next'), '/dashboard')
  assert.equal(queryText(request({ next: '' }), 'next'), undefined)
  assert.equal(queryText(request({ next: 5 }), 'next'), undefined)
  assert.equal(queryText(request(undefined), 'next'), undefined)
  assert.equal(queryText(request({ next: 'y'.repeat(600) }), 'next'), 'y'.repeat(500))
})
