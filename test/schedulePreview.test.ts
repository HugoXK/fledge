import test from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { Store } from '../src/db.js'
import { MockRunner } from '../src/jobs/mock.js'
import { formBody, makeUser, MemoryMailer, sessionFor, testConfig } from './helpers.js'

// #544, second slice: the planner is reachable by a person. These are the two
// surfaces a maintainer touches — the JSON preview and the console page — and
// they must agree because both call the same planner.
async function fixture() {
  const store = new Store(':memory:')
  const built = await buildApp({ config: testConfig(), store, mailer: new MemoryMailer(), runner: new MockRunner(), startScheduler: false })
  const user = makeUser(store, { login: 'schedule-owner', status: 'approved' })
  const session = sessionFor(built, user)
  return { built, cookie: session.cookie, csrf: session.csrf, user }
}

function previewUrl(params: Record<string, string>): string {
  return `/api/schedule/preview?${new URLSearchParams(params).toString()}`
}

test('the JSON preview returns the next weekday 09:00 in the requested zone', async () => {
  const { built, cookie } = await fixture()
  try {
    const response = await built.app.inject({
      method: 'GET',
      url: previewUrl({ cron: '0 9 * * 1-5', timezone: 'Asia/Shanghai', count: '3', from: '2026-11-16T00:00:00Z' }),
      headers: { cookie },
    })
    assert.equal(response.statusCode, 200)
    const body = response.json() as {
      times: Array<{ at: string; local: string; offset: string; timezone: string; skipped: string[] }>
      truncated: boolean
      schedule: { kind: string; expression: string; timezone: string }
    }
    assert.equal(body.schedule.kind, 'cron')
    assert.equal(body.schedule.expression, '0 9 * * 1-5')
    assert.equal(body.schedule.timezone, 'Asia/Shanghai')
    assert.deepEqual(body.times.map((time) => time.at), ['2026-11-16T01:00:00.000Z', '2026-11-17T01:00:00.000Z', '2026-11-18T01:00:00.000Z'])
    assert.deepEqual(body.times.map((time) => time.local), ['2026-11-16 09:00', '2026-11-17 09:00', '2026-11-18 09:00'])
    assert.deepEqual(body.times.map((time) => time.offset), ['GMT+8', 'GMT+8', 'GMT+8'])
    assert.deepEqual(body.times.map((time) => time.timezone), ['Asia/Shanghai', 'Asia/Shanghai', 'Asia/Shanghai'])
    assert.deepEqual(body.times.map((time) => time.skipped), [[], [], []])
    assert.equal(body.truncated, false)
  } finally {
    await built.close()
  }
})

test('a spring-forward gap is reported as skipped, not shifted', async () => {
  const { built, cookie } = await fixture()
  try {
    const response = await built.app.inject({
      method: 'GET',
      url: previewUrl({ cron: '0 2 * * *', timezone: 'America/New_York', count: '2', from: '2026-03-07T00:00:00Z' }),
      headers: { cookie },
    })
    assert.equal(response.statusCode, 200)
    const body = response.json() as { times: Array<{ at: string; local: string; skipped: string[] }> }
    // 02:00 exists on 03-07 (EST) and on 03-09 (EDT); 02:00 on 03-08 does not.
    assert.deepEqual(body.times.map((time) => time.at), ['2026-03-07T07:00:00.000Z', '2026-03-09T06:00:00.000Z'])
    assert.deepEqual(body.times.map((time) => time.local), ['2026-03-07 02:00', '2026-03-09 02:00'])
    assert.deepEqual(body.times.map((time) => time.skipped), [[], ['2026-03-08 02:00']])
  } finally {
    await built.close()
  }
})

test('an interval preview has no zone and fires on whole multiples of its length', async () => {
  const { built, cookie } = await fixture()
  try {
    const response = await built.app.inject({
      method: 'GET',
      url: previewUrl({ every: '90s', count: '3', from: '2026-11-16T00:00:00Z' }),
      headers: { cookie },
    })
    assert.equal(response.statusCode, 200)
    const body = response.json() as { schedule: { kind: string; everyMs: number; timezone?: string }; times: Array<{ at: string; local: string | null; offset: string | null; timezone: string | null }>; truncated: boolean }
    assert.equal(body.schedule.kind, 'interval')
    assert.equal(body.schedule.everyMs, 90000)
    assert.equal(body.schedule.timezone, undefined)
    assert.deepEqual(body.times.map((time) => time.at), ['2026-11-16T00:01:30.000Z', '2026-11-16T00:03:00.000Z', '2026-11-16T00:04:30.000Z'])
    assert.deepEqual(body.times.map((time) => time.local), [null, null, null])
    assert.deepEqual(body.times.map((time) => time.offset), [null, null, null])
    assert.deepEqual(body.times.map((time) => time.timezone), [null, null, null])
    assert.equal(body.truncated, false)
  } finally {
    await built.close()
  }
})

test('a window that ends before the count is reported as truncated', async () => {
  const { built, cookie } = await fixture()
  try {
    const response = await built.app.inject({
      method: 'GET',
      url: previewUrl({ cron: '0 9 * * *', timezone: 'UTC', count: '5', from: '2026-11-16T00:00:00Z', end_at: '2026-11-17T12:00:00Z' }),
      headers: { cookie },
    })
    assert.equal(response.statusCode, 200)
    const body = response.json() as { times: Array<{ at: string }>; truncated: boolean }
    assert.deepEqual(body.times.map((time) => time.at), ['2026-11-16T09:00:00.000Z', '2026-11-17T09:00:00.000Z'])
    assert.equal(body.truncated, true)
  } finally {
    await built.close()
  }
})

test('each refusal names the operation that is wrong', async () => {
  const { built, cookie } = await fixture()
  const headers = { cookie: `${cookie}; fledge_lang=en` }
  try {
    const zone = await built.app.inject({ method: 'GET', url: previewUrl({ cron: '0 9 * * *', timezone: '+05:00' }), headers })
    assert.equal(zone.statusCode, 400)
    const zoneBody = zone.json() as { error: string }
    assert.ok(zoneBody.error.includes('+05:00'))
    assert.ok(zoneBody.error.includes('fixed UTC offset'))
    assert.ok(zoneBody.error.includes('IANA'))

    const expression = await built.app.inject({ method: 'GET', url: previewUrl({ cron: '0 9 * *', timezone: 'UTC' }), headers })
    assert.equal(expression.statusCode, 400)
    const expressionBody = expression.json() as { error: string }
    assert.ok(expressionBody.error.includes('five fields'))
    assert.ok(expressionBody.error.includes('0 9 * *'))

    const range = await built.app.inject({ method: 'GET', url: previewUrl({ cron: '0 9 * * *', timezone: 'UTC', count: '0' }), headers })
    assert.equal(range.statusCode, 400)
    const rangeBody = range.json() as { error: string }
    assert.ok(rangeBody.error.includes('count'))
    assert.ok(rangeBody.error.includes('between 1 and 20'))

    const both = await built.app.inject({ method: 'GET', url: previewUrl({ cron: '0 9 * * *', every: '1h', timezone: 'UTC' }), headers })
    assert.equal(both.statusCode, 400)
    assert.ok((both.json() as { error: string }).error.includes('not both'))

    const neither = await built.app.inject({ method: 'GET', url: previewUrl({ timezone: 'UTC' }), headers })
    assert.equal(neither.statusCode, 400)
    assert.ok((neither.json() as { error: string }).error.includes('give "cron"'))
    assert.ok((neither.json() as { error: string }).error.includes('"every"'))
  } finally {
    await built.close()
  }
})

test('the console page shows the same local times and keeps the form filled', async () => {
  const { built, cookie } = await fixture()
  try {
    const page = await built.app.inject({
      method: 'GET',
      url: `/schedule?${new URLSearchParams({ cron: '0 9 * * 1-5', timezone: 'Asia/Shanghai', count: '3', from: '2026-11-16T00:00:00Z' }).toString()}`,
      headers: { cookie },
    })
    assert.equal(page.statusCode, 200)
    assert.ok(page.body.includes('2026-11-16 09:00'))
    assert.ok(page.body.includes('2026-11-17 09:00'))
    assert.ok(page.body.includes('Asia/Shanghai'))
    assert.ok(page.body.includes('name="cron"'))
    assert.ok(page.body.includes('value="0 9 * * 1-5"'))
  } finally {
    await built.close()
  }
})

test('the console page echoes the zone an interval URL carries', async () => {
  const { built, cookie } = await fixture()
  try {
    // #1058 rework: the interval panel has no zone control, so this zone can only
    // come from a hand-written URL. Dropping it before the page renders silently
    // replaced the maintainer's value with the default in the select, which is a
    // form rewrite nobody asked for; the page keeps it in the form.
    const page = await built.app.inject({
      method: 'GET',
      url: `/schedule?${new URLSearchParams({ mode: 'interval', every_amount: '2', every_unit: 'h', timezone: 'Europe/Berlin', count: '4', from: '2026-11-16T00:00:00Z' }).toString()}`,
      headers: { cookie },
    })
    assert.equal(page.statusCode, 200, 'the interval itself is valid, so the page previews')
    assert.match(page.body, /value="Europe\/Berlin" selected/, 'the submitted zone is echoed, not replaced by the default')
  } finally {
    await built.close()
  }
})

test('the console page explains a bad expression instead of returning a bare 400', async () => {
  const { built, cookie } = await fixture()
  try {
    const page = await built.app.inject({
      method: 'GET',
      url: `/schedule?${new URLSearchParams({ cron: '0 9 * *', timezone: 'UTC' }).toString()}`,
      headers: { cookie: `${cookie}; fledge_lang=en` },
    })
    assert.equal(page.statusCode, 400)
    assert.ok(page.body.includes('five fields'))
    assert.ok(page.body.includes('name="cron"'))
    assert.ok(page.body.includes('value="0 9 * *"'))
  } finally {
    await built.close()
  }
})

// #615: the refusal is authored by the planner, and the alert banner prints it
// verbatim, so both languages have to be produced at the point the reason is
// raised. Six sampled refusals cover the six builders in this surface.
test('every preview refusal reaches the alert banner in the reader language', async () => {
  const { built, cookie } = await fixture()
  const cases: Array<{ params: Record<string, string>; zh: string; en: string }> = [
    { params: { cron: '* * *', timezone: 'UTC' }, zh: 'cron 表达式有五个字段', en: 'a cron expression is five fields' },
    { params: { every: '15x' }, zh: '没有支持的单位', en: 'has no supported unit' },
    { params: { cron: '0 9 * * *', timezone: 'UTC', from: '2026-11-16T09:00' }, zh: '必须是带偏移的 ISO 8601 时间点', en: 'must be an ISO 8601 instant with an offset' },
    { params: { cron: '0 9 * * *', every: '1h', timezone: 'UTC' }, zh: '不能同时给', en: 'not both' },
    { params: { every: '1d', timezone: 'Asia/Shanghai' }, zh: '间隔没有时区', en: 'an interval has no timezone' },
    { params: { cron: '0 9 * * *', timezone: 'UTC', count: '99' }, zh: '必须是 1 到 20 之间的整数', en: 'must be a whole number between 1 and 20' },
  ]
  try {
    for (const sample of cases) {
      const query = new URLSearchParams(sample.params).toString()
      for (const locale of ['zh', 'en'] as const) {
        const page = await built.app.inject({
          method: 'GET',
          url: `/schedule?${query}`,
          headers: { cookie: `${cookie}; fledge_lang=${locale}` },
        })
        assert.equal(page.statusCode, 400)
        const expected = sample[locale]
        const other = locale === 'zh' ? sample.en : sample.zh
        assert.ok(page.body.includes(expected), `${locale} banner for ${query} should include ${expected}`)
        assert.ok(!page.body.includes(other), `${locale} banner for ${query} should not include ${other}`)
      }
    }
  } finally {
    await built.close()
  }
})

test('friendly schedule modes build the same planner input without cron syntax', async () => {
  const { built, cookie } = await fixture()
  const cases: Array<{ params: Record<string, string>; expression?: string; everyMs?: number }> = [
    { params: { mode: 'daily', time: '09:30', timezone: 'Asia/Shanghai' }, expression: '30 9 * * *' },
    { params: { mode: 'weekdays', time: '09:30', timezone: 'Asia/Shanghai' }, expression: '30 9 * * 1-5' },
    { params: { mode: 'weekly', weekday: '3', time: '09:30', timezone: 'Asia/Shanghai' }, expression: '30 9 * * 3' },
    { params: { mode: 'monthly', month_day: '15', time: '09:30', timezone: 'Asia/Shanghai' }, expression: '30 9 15 * *' },
    { params: { mode: 'interval', every_amount: '15', every_unit: 'm' }, everyMs: 900000 },
    { params: { mode: 'custom', cron: '0 9 * * 1-5', timezone: 'UTC' }, expression: '0 9 * * 1-5' },
  ]
  try {
    for (const sample of cases) {
      const response = await built.app.inject({
        method: 'GET',
        url: previewUrl({ ...sample.params, count: '2', from: '2026-11-16T00:00:00Z' }),
        headers: { cookie },
      })
      assert.equal(response.statusCode, 200, JSON.stringify(sample.params))
      const body = response.json() as { schedule: { kind: string; expression?: string; everyMs?: number; timezone?: string } }
      if (sample.expression !== undefined) {
        assert.equal(body.schedule.kind, 'cron')
        assert.equal(body.schedule.expression, sample.expression)
      } else {
        assert.equal(body.schedule.kind, 'interval')
        assert.equal(body.schedule.everyMs, sample.everyMs)
        assert.equal(body.schedule.timezone, undefined, 'an interval mode ignores the submitted timezone')
      }
    }
  } finally {
    await built.close()
  }
})

test('a friendly mode refuses the field that is wrong and keeps the page usable', async () => {
  const { built, cookie } = await fixture()
  const headers = { cookie: `${cookie}; fledge_lang=en` }
  try {
    const time = await built.app.inject({ method: 'GET', url: previewUrl({ mode: 'daily', time: '25:00', timezone: 'UTC' }), headers })
    assert.equal(time.statusCode, 400)
    assert.ok((time.json() as { error: string }).error.includes('25:00'))

    const weekday = await built.app.inject({ method: 'GET', url: previewUrl({ mode: 'weekly', weekday: '9', time: '09:00', timezone: 'UTC' }), headers })
    assert.equal(weekday.statusCode, 400)
    assert.ok((weekday.json() as { error: string }).error.includes('weekday'))

    const day = await built.app.inject({ method: 'GET', url: previewUrl({ mode: 'monthly', month_day: '32', time: '09:00', timezone: 'UTC' }), headers })
    assert.equal(day.statusCode, 400)
    assert.ok((day.json() as { error: string }).error.includes('month_day'))

    const unknown = await built.app.inject({ method: 'GET', url: previewUrl({ mode: 'sometimes', time: '09:00' }), headers })
    assert.equal(unknown.statusCode, 400)
    assert.ok((unknown.json() as { error: string }).error.includes('sometimes'))
  } finally {
    await built.close()
  }
})

test('the schedule page leads with a mode picker and keeps cron in the advanced group', async () => {
  const { built, cookie } = await fixture()
  try {
    const page = await built.app.inject({ method: 'GET', url: '/schedule', headers: { cookie } })
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /name="mode"/)
    assert.match(page.body, /data-schedule-form/)
    assert.match(page.body, /data-schedule-panel="interval"/)
    assert.match(page.body, /data-schedule-panel="daily"/)
    assert.match(page.body, /data-schedule-panel="custom"/)
    assert.match(page.body, /type="time"/)
    assert.match(page.body, /name="every_amount"/)
    assert.match(page.body, /name="cron"/)
    assert.match(page.body, /advanced-help/)
  } finally {
    await built.close()
  }
})

test('the JSON preview authors its refusal in the same reader locale', async () => {
  const { built, cookie } = await fixture()
  try {
    for (const locale of ['zh', 'en'] as const) {
      const response = await built.app.inject({
        method: 'GET',
        url: previewUrl({ every: '15x' }),
        headers: { cookie: `${cookie}; fledge_lang=${locale}` },
      })
      assert.equal(response.statusCode, 400)
      const { error } = response.json() as { error: string }
      assert.ok(error.includes(locale === 'zh' ? '没有支持的单位' : 'has no supported unit'))
      assert.ok(!error.includes(locale === 'zh' ? 'has no supported unit' : '没有支持的单位'))
    }
  } finally {
    await built.close()
  }
})

// The pure half: the two refusals and the two DST shapes the route tests cannot
// pin without a page, asserted against the planner directly.
test('an interval that carries a timezone is refused by name, not silently ignored', async () => {
  const { parsePreviewQuery } = await import('../src/schedules/preview.js')
  const refused = parsePreviewQuery({ every: '1d', timezone: 'Asia/Shanghai' }, Date.parse('2026-11-16T00:00:00Z'))
  assert.equal(refused.ok, false)
  if (!refused.ok) {
    assert.ok(refused.reason.includes('interval has no timezone'))
    assert.ok(refused.reason.includes('"timezone"'))
  }
  const accepted = parsePreviewQuery({ every: '1d' }, Date.parse('2026-11-16T00:00:00Z'))
  assert.equal(accepted.ok, true)
})

test('a whole local day that never existed is reported as skipped, not shifted', async () => {
  const { parsePreviewQuery, previewSchedule } = await import('../src/schedules/preview.js')
  const parsed = parsePreviewQuery({ cron: '0 9 * * *', timezone: 'Pacific/Apia', count: '3', from: '2011-12-28T00:00:00Z' }, 0)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  const result = previewSchedule(parsed.request)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.times.map((time) => time.at), ['2011-12-28T19:00:00.000Z', '2011-12-29T19:00:00.000Z', '2011-12-30T19:00:00.000Z'])
  assert.deepEqual(result.times.map((time) => time.local), ['2011-12-28 09:00', '2011-12-29 09:00', '2011-12-31 09:00'])
  assert.deepEqual(result.times.map((time) => time.skipped), [[], [], ['2011-12-30 09:00']])
})

test('a fall-back wall time that happens twice is previewed once, at the earlier instant', async () => {
  const { parsePreviewQuery, previewSchedule } = await import('../src/schedules/preview.js')
  const parsed = parsePreviewQuery({ cron: '30 1 * * *', timezone: 'America/New_York', count: '3', from: '2026-10-31T00:00:00Z' }, 0)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  const result = previewSchedule(parsed.request)
  assert.equal(result.ok, true)
  if (!result.ok) return
  // 01:30 occurs at 05:30Z and again at 06:30Z on 2026-11-01; only the earlier one
  // is a run, and the next run is the following day.
  assert.deepEqual(result.times.map((time) => time.at), ['2026-10-31T05:30:00.000Z', '2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z'])
  assert.deepEqual(result.times.map((time) => time.offset), ['GMT-4', 'GMT-4', 'GMT-5'])
})

test('the preview refuses a count outside 1..20 and a window it cannot walk', async () => {
  const { previewSchedule } = await import('../src/schedules/preview.js')
  const { parseSchedule } = await import('../src/schedules/next.js')
  const schedule = parseSchedule({ cron: '0 9 * * *', timezone: 'UTC' })
  assert.equal(schedule.ok, true)
  if (!schedule.ok) return
  const tooMany = previewSchedule({ schedule: schedule.schedule, from: Date.parse('2026-11-16T00:00:00Z'), count: 21 })
  assert.equal(tooMany.ok, false)
  if (!tooMany.ok) assert.ok(tooMany.reason.includes('count 21 must be a whole number between 1 and 20'))
  const windowed = parseSchedule({ everyMs: 3_600_000, startAt: Date.parse('2026-11-16T00:00:00Z'), endAt: Date.parse('2026-11-16T03:00:00Z') })
  assert.equal(windowed.ok, true)
  if (!windowed.ok) return
  const result = previewSchedule({ schedule: windowed.schedule, from: Date.parse('2026-11-16T00:00:00Z'), count: 5 })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.times.map((time) => time.at), ['2026-11-16T01:00:00.000Z', '2026-11-16T02:00:00.000Z'])
  assert.equal(result.truncated, true)
})

test('the preview reads a closed set of query names and copies no other key', async () => {
  const { built, cookie } = await fixture()
  try {
    const response = await built.app.inject({
      method: 'GET',
      url: `/api/schedule/preview?${new URLSearchParams([['cron', '0 9 * * *'], ['timezone', 'UTC'], ['__proto__', 'polluted'], ['constructor', 'x'], ['toString', 'y']]).toString()}`,
      headers: { cookie },
    })
    assert.equal(response.statusCode, 200)
    const body = response.json() as { times: Array<{ at: string }> }
    assert.equal(body.times.length, 5)
    // The helper builds its record from a literal, so a user-supplied name cannot
    // become a property name; this pins the allowlist the CodeQL sink needed.
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
  } finally {
    await built.close()
  }
})

test('the page opens as an empty form rather than a refusal', async () => {
  const { built, cookie } = await fixture()
  try {
    const page = await built.app.inject({ method: 'GET', url: '/schedule', headers: { cookie } })
    assert.equal(page.statusCode, 200)
    assert.ok(page.body.includes('name="cron"'))
    assert.ok(!page.body.includes('give "cron"'))
  } finally {
    await built.close()
  }
})

// #1054: the summary printed above the table is a statement about the same
// interval the rows are laid on, so it echoes the stored value instead of
// rounding it. A 90-second interval used to read "every 2 minute(s)" directly
// above rows 90 seconds apart, while the console's own field read `90s`.
test('the preview summary echoes an interval the planner could not round', async () => {
  const { built, cookie } = await fixture()
  const summaryOf = async (params: Record<string, string>, locale: 'en' | 'zh'): Promise<string> => {
    const page = await built.app.inject({
      method: 'GET',
      url: `/schedule?${new URLSearchParams({ count: '2', from: '2026-11-16T00:00:00Z', ...params }).toString()}`,
      headers: { cookie: `${cookie}; fledge_lang=${locale}` },
    })
    assert.equal(page.statusCode, 200)
    return page.body
  }
  try {
    const english = await summaryOf({ every: '90s' }, 'en')
    assert.ok(english.includes('every 90s'), 'a 90-second interval is echoed as 90s')
    assert.ok(!english.includes('every 2 minute'), 'the summary does not round 90 seconds up to 2 minutes')
    assert.ok(english.includes('(90000 ms)'), 'the exact millisecond value stays beside it')

    const chinese = await summaryOf({ every: '90s' }, 'zh')
    assert.ok(chinese.includes('每 90s'), 'the Chinese summary echoes the same interval')
    assert.ok(!chinese.includes('每 2 分钟'), 'the Chinese summary does not round it either')

    // A whole number of minutes still reads as minutes, so the fix does not
    // turn every familiar cadence into a raw suffix.
    assert.ok((await summaryOf({ every: '15m' }, 'en')).includes('every 15 minute(s)'))
    assert.ok((await summaryOf({ every: '15m' }, 'zh')).includes('每 15 分钟'))
    assert.ok((await summaryOf({ every: '2h' }, 'en')).includes('every 2 hour(s)'))
    assert.ok((await summaryOf({ every: '1d' }, 'en')).includes('every 1 day(s)'))
  } finally {
    await built.close()
  }
})

// #1058: an interval has no zone. The planner already refused one that arrived
// as a bare `every=`, but the `mode=interval` path built its request and dropped
// the zone, so the same zone was refused in one shape and accepted in the other.
// One rule, asserted against both shapes, and the console keeps previewing
// because its interval mode has no zone control to send.
test('an interval with a zone is refused the same way with and without mode', async () => {
  const { built, cookie } = await fixture()
  try {
    const bare = await built.app.inject({
      method: 'GET',
      url: previewUrl({ every: '2h', timezone: 'Asia/Shanghai', count: '2', from: '2026-11-16T00:00:00Z' }),
      headers: { cookie: `${cookie}; fledge_lang=en` },
    })
    const withMode = await built.app.inject({
      method: 'GET',
      url: previewUrl({ mode: 'interval', every_amount: '2', every_unit: 'h', timezone: 'Asia/Shanghai', count: '2', from: '2026-11-16T00:00:00Z' }),
      headers: { cookie: `${cookie}; fledge_lang=en` },
    })
    assert.equal(bare.statusCode, 400, 'a bare interval with a zone is refused')
    const bareError = (bare.json() as { error: string }).error
    assert.match(bareError, /no timezone/)
    assert.equal(withMode.statusCode, bare.statusCode, 'mode=interval must refuse the zone exactly like the bare form')
    assert.equal((withMode.json() as { error: string }).error, bareError, 'the same sentence, not a second reason')
    assert.equal(built.store.scheduleForRepo('none'), undefined, 'a preview writes nothing')
  } finally {
    await built.close()
  }
})

test('an interval without a zone previews identically with and without mode', async () => {
  const { built, cookie } = await fixture()
  try {
    const bare = await built.app.inject({
      method: 'GET',
      url: previewUrl({ every: '90m', count: '3', from: '2026-11-16T00:00:00Z' }),
      headers: { cookie },
    })
    const withMode = await built.app.inject({
      method: 'GET',
      url: previewUrl({ mode: 'interval', every_amount: '90', every_unit: 'm', count: '3', from: '2026-11-16T00:00:00Z' }),
      headers: { cookie },
    })
    // The mode's unit set is m/h/d, so 90 seconds is expressed in minutes there;
    // both must land on the same instants for the interval they name.
    assert.equal(bare.statusCode, 200)
    assert.equal(withMode.statusCode, 200)
    const modeBody = withMode.json() as { schedule: { kind: string; everyMs: number }; times: Array<{ at: string }> }
    assert.equal(modeBody.schedule.kind, 'interval')
    const bareBody = bare.json() as { times: Array<{ at: string }> }
    assert.deepEqual(modeBody.times.map((time) => time.at), bareBody.times.map((time) => time.at), 'the two shapes name the same instants')
    assert.deepEqual(modeBody.times.map((time) => time.at), ['2026-11-16T01:30:00.000Z', '2026-11-16T03:00:00.000Z', '2026-11-16T04:30:00.000Z'])
  } finally {
    await built.close()
  }
})

test('the console keeps previewing an interval while its shared zone select stays in the form', async () => {
  const { built, cookie } = await fixture()
  try {
    // The form always submits the shared timezone select (it defaults to
    // Asia/Shanghai), and the interval panel has no zone control of its own.
    const page = await built.app.inject({
      method: 'GET',
      url: `/schedule?mode=interval&every_amount=15&every_unit=m&timezone=Asia/Shanghai&count=3&from=2026-11-16T00:00:00Z`,
      headers: { cookie },
    })
    assert.equal(page.statusCode, 200, 'the interval mode still previews on the page')
    assert.match(page.body, /data-schedule-panel="interval"/)
    // The same query against the API is the refusal, because the API has no
    // interval panel to know the zone came from the shared select.
    const api = await built.app.inject({
      method: 'GET',
      url: previewUrl({ mode: 'interval', every_amount: '15', every_unit: 'm', timezone: 'Asia/Shanghai', count: '3' }),
      headers: { cookie },
    })
    assert.equal(api.statusCode, 400)
  } finally {
    await built.close()
  }
})

test('an impossible calendar date is refused instead of rolled forward', async () => {
  const { parsePreviewQuery } = await import('../src/schedules/preview.js')
  const base = { cron: '0 9 * * *', timezone: 'UTC' }
  for (const startAt of ['2099-02-31T09:00:00+08:00', '2026-04-31T09:00:00Z', '2027-02-29T09:00:00Z']) {
    const refused = parsePreviewQuery({ ...base, start_at: startAt }, 0)
    assert.equal(refused.ok, false, `start_at ${startAt} is not a real date`)
    if (!refused.ok) {
      assert.match(refused.reason, /start_at/)
      assert.match(refused.reason, /not a valid|不是有效/)
    }
  }
  const badEnd = parsePreviewQuery({ ...base, end_at: '2026-04-31T09:00:00Z' }, 0)
  assert.equal(badEnd.ok, false, 'end_at is held to the same calendar')
  if (!badEnd.ok) assert.match(badEnd.reason, /end_at/)
  const badFrom = parsePreviewQuery({ every: '1d', from: '2026-02-30T00:00:00Z' }, 0)
  assert.equal(badFrom.ok, false, 'from is held to the same calendar')
  if (!badFrom.ok) assert.match(badFrom.reason, /from/)

  for (const instant of ['2028-02-29T09:00:00Z', '2000-02-29T09:00:00Z']) {
    const accepted = parsePreviewQuery({ ...base, start_at: instant }, 0)
    assert.equal(accepted.ok, true, `${instant} is a real leap day`)
    if (accepted.ok) assert.equal(accepted.request.schedule.startAt, Date.parse(instant))
  }
  const acceptedEnd = parsePreviewQuery({ ...base, end_at: '2028-02-29T09:00:00Z' }, 0)
  assert.equal(acceptedEnd.ok, true, 'a real end_at stays accepted')
  const acceptedFrom = parsePreviewQuery({ every: '1d', from: '2000-02-29T00:00:00Z' }, 0)
  assert.equal(acceptedFrom.ok, true, 'a real from stays accepted')
})

test('the JSON preview refuses an impossible start_at with a named field', async () => {
  const { built, cookie } = await fixture()
  try {
    const response = await built.app.inject({
      method: 'GET',
      url: previewUrl({ cron: '0 9 * * *', timezone: 'UTC', start_at: '2099-02-31T09:00:00+08:00' }),
      headers: { cookie },
    })
    assert.equal(response.statusCode, 400)
    const { error } = response.json() as { error: string }
    assert.match(error, /start_at/)
    assert.match(error, /not a valid|不是有效/)
  } finally {
    await built.close()
  }
})

test('the schedule form refuses an impossible start_at without writing', async () => {
  const { built, cookie, csrf, user } = await fixture()
  try {
    const repo = built.store.createRepo({
      id: 'repo_bad_instant', userId: user.id, owner: 'o', name: 'bad-instant',
      defaultBranch: 'main', tokenEnc: 'x', permission: 'admin',
      repoRole: 'developer', goal: 'fix bugs', autoIterate: true, intervalMinutes: 1440,
    })
    const response = await built.app.inject({
      method: 'POST',
      url: `/repos/${repo.id}/schedule`,
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({ csrf, cron: '0 9 * * *', timezone: 'UTC', start_at: '2099-02-31T09:00:00+08:00' }),
    })
    assert.equal(response.statusCode, 302)
    const location = String(response.headers.location)
    assert.match(location, /refused=/)
    assert.doesNotMatch(location, /saved=1/)
    assert.equal(built.store.scheduleForRepo(repo.id), undefined, 'nothing is saved')
    const audits = built.store.all<{ total: number }>("SELECT COUNT(*) AS total FROM audit_log WHERE action = 'schedule.saved'")[0]?.total ?? 0
    assert.equal(audits, 0, 'no schedule.saved audit is appended')
  } finally {
    await built.close()
  }
})

test('a preview occurrence beyond the Date range is refused, not thrown', async () => {
  const { previewSchedule } = await import('../src/schedules/preview.js')
  const { parseSchedule } = await import('../src/schedules/next.js')
  const schedule = parseSchedule({ everyMs: 60_000 })
  assert.equal(schedule.ok, true)
  if (!schedule.ok) return
  const result = previewSchedule({ schedule: schedule.schedule, from: 8_640_000_000_000_000, count: 1 })
  assert.equal(result.ok, false, 'an occurrence beyond the representable range is a refusal, not a RangeError')
  if (!result.ok) assert.match(result.reason, /time range|时间范围/)
})

test('the JSON preview returns a 400 for an occurrence beyond the Date range', async () => {
  const { built, cookie } = await fixture()
  try {
    const response = await built.app.inject({
      method: 'GET',
      url: previewUrl({ every: '1m', from: '+275760-09-13T00:00:00Z', count: '1' }),
      headers: { cookie },
    })
    assert.equal(response.statusCode, 400)
    const body = response.json() as { error?: string }
    assert.ok(typeof body.error === 'string' && body.error.length > 0, 'the refusal carries an error')
  } finally {
    await built.close()
  }
})

test('a cron preview occurrence beyond the Date range is refused, not thrown', async () => {
  const { previewSchedule } = await import('../src/schedules/preview.js')
  const { parseSchedule } = await import('../src/schedules/next.js')
  const schedule = parseSchedule({ cron: '0 9 * * *', timezone: 'UTC' })
  assert.equal(schedule.ok, true)
  if (!schedule.ok) return
  const result = previewSchedule({ schedule: schedule.schedule, from: 8_640_000_000_000_000, count: 1 })
  assert.equal(result.ok, false, 'a cron occurrence beyond the representable range is a refusal, not a RangeError')
  if (!result.ok) assert.match(result.reason, /time range|时间范围/)
})

test('the JSON preview returns a 400 for a cron occurrence beyond the Date range', async () => {
  const { built, cookie } = await fixture()
  try {
    const response = await built.app.inject({
      method: 'GET',
      url: previewUrl({ cron: '0 9 * * *', timezone: 'UTC', from: '+275760-09-13T00:00:00Z', count: '1' }),
      headers: { cookie },
    })
    assert.equal(response.statusCode, 400)
    const body = response.json() as { error?: string }
    assert.ok(typeof body.error === 'string' && body.error.length > 0, 'the refusal carries an error')
    assert.match(body.error, /time range|时间范围/)
  } finally {
    await built.close()
  }
})

test('the schedule page returns a 400 for a cron occurrence beyond the Date range', async () => {
  const { built, cookie } = await fixture()
  try {
    const query = new URLSearchParams({ cron: '0 9 * * *', timezone: 'UTC', from: '+275760-09-13T00:00:00Z', count: '1' })
    const response = await built.app.inject({
      method: 'GET',
      url: `/schedule?${query.toString()}`,
      headers: { cookie },
    })
    assert.equal(response.statusCode, 400)
    assert.match(response.body, /time range|时间范围/)
  } finally {
    await built.close()
  }
})

test('the last two representable preview instants are still returned', async () => {
  const { built, cookie } = await fixture()
  try {
    const response = await built.app.inject({
      method: 'GET',
      url: previewUrl({ every: '1m', from: '+275760-09-12T23:58:00Z', count: '2' }),
      headers: { cookie },
    })
    assert.equal(response.statusCode, 200)
    const body = response.json() as { times: Array<{ at: string }> }
    assert.deepEqual(body.times.map((time) => time.at), ['+275760-09-12T23:59:00.000Z', '+275760-09-13T00:00:00.000Z'])
  } finally {
    await built.close()
  }
})

test('a preview whose from is outside the Date range is refused before formatting', async () => {
  const { previewSchedule } = await import('../src/schedules/preview.js')
  const { parseSchedule } = await import('../src/schedules/next.js')
  const schedule = parseSchedule({ everyMs: 60_000, endAt: 1_000 })
  assert.equal(schedule.ok, true)
  if (!schedule.ok) return
  const result = previewSchedule({ schedule: schedule.schedule, from: 8_640_000_000_000_001, count: 1 })
  assert.equal(result.ok, false, 'an out-of-range from is a refusal, not a RangeError')
  if (!result.ok) assert.match(result.reason, /time range|时间范围/)
})
