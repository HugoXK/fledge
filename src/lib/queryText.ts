import type { FastifyRequest } from 'fastify'

// One reader for a bounded query string. It returns undefined for an absent or
// empty value so a handler cannot mistake '' for a present choice.
export function queryText(request: FastifyRequest, name: string): string | undefined {
  const value = (request.query as Record<string, unknown> | undefined)?.[name]
  return typeof value === 'string' && value !== '' ? value.slice(0, 500) : undefined
}

// The preview's query is a closed set of names, so it is read into a literal: a
// user-supplied key never becomes a property name. A loop over
// `Object.entries(query)` did, which was remote property injection (CodeQL
// `js/remote-property-injection` at this helper), and the allowlist is the same
// shape `form()` uses in `src/app.ts` for a form body.
export function previewQuery(request: FastifyRequest): Record<string, string | undefined> {
  return {
    mode: queryText(request, 'mode'),
    cron: queryText(request, 'cron'),
    every: queryText(request, 'every'),
    every_amount: queryText(request, 'every_amount'),
    every_unit: queryText(request, 'every_unit'),
    // #677: the page posts one clock per panel under `<mode>_time`, so no two
    // panels can collide in one request; `time` stays for the documented API.
    time: queryText(request, 'time'),
    daily_time: queryText(request, 'daily_time'),
    weekdays_time: queryText(request, 'weekdays_time'),
    weekly_time: queryText(request, 'weekly_time'),
    monthly_time: queryText(request, 'monthly_time'),
    weekday: queryText(request, 'weekday'),
    month_day: queryText(request, 'month_day'),
    timezone: queryText(request, 'timezone'),
    from: queryText(request, 'from'),
    start_at: queryText(request, 'start_at'),
    end_at: queryText(request, 'end_at'),
    count: queryText(request, 'count'),
  }
}
