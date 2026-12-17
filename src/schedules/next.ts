// #544, first slice: the scheduling core.
//
// A schedule is a five-field cron expression or a fixed interval, bound to an
// IANA timezone and an optional `[start_at, end_at)` window. `nextTime` is the
// one function that turns a schedule into the next instant, so a preview and the
// worker cannot disagree about when a run is due.
//
// DST is handled explicitly, because a wall-clock loop is where this usually
// goes wrong:
//   - a local time that does not exist (spring forward) is skipped, not shifted;
//   - a local time that happens twice (fall back) fires once, at the earlier
//     instant, and a poll inside the repeated hour does not fire it again.
//
// Not in this slice, by design: occurrence rows, leases, misfire policies,
// budgets and the notification outbox. They build on this function.

import type { Translate } from '../i18n.js'

const ENGLISH: Translate = (_zh, en) => en

interface Label {
  zh: string
  en: string
}

export interface CronSchedule {
  kind: 'cron'
  /** The expression exactly as it was accepted, for display. */
  expression: string
  timezone: string
  startAt: number | null
  endAt: number | null
}

export interface IntervalSchedule {
  kind: 'interval'
  everyMs: number
  startAt: number | null
  endAt: number | null
}

export type Schedule = CronSchedule | IntervalSchedule

export type ScheduleInput =
  | { cron: string; timezone: string; startAt?: number | null; endAt?: number | null }
  | { everyMs: number; startAt?: number | null; endAt?: number | null }

export type ScheduleParse = { ok: true; schedule: Schedule } | { ok: false; reason: string }

interface CronFields {
  minutes: number[]
  hours: number[]
  daysOfMonth: number[]
  months: number[]
  daysOfWeek: number[]
  domWildcard: boolean
  dowWildcard: boolean
}

const MINUTE = 60_000
const DAY = 86_400_000
// A five-field cron repeats within a year except for a few pathological
// combinations (`0 0 30 2 *` never matches) and the leap-day gap: 29 February can
// be eight years apart (2096 -> 2104, because 2100 is not a leap year). Ten years
// covers that gap, so `0 0 29 2 *` resolves instead of answering null for a
// schedule that does fire.
const MAX_DAYS = 366 * 10
const MAX_INTERVAL = 30 * DAY

function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason }
}

// `Intl` also accepts a fixed offset such as `+05:00`, and that is not an IANA
// zone: the contract is a zone name, so a schedule follows the offset changes its
// zone makes. A fixed offset would pin the wall clock and silently never observe a
// DST transition, so it is refused by name rather than left to `Intl`.
function timezoneProblem(timezone: string, t: Translate): string | null {
  const trimmed = timezone.trim()
  const upper = trimmed.toUpperCase()
  const signed = trimmed.startsWith('+') || trimmed.startsWith('-')
  const prefixed = upper.startsWith('UTC+') || upper.startsWith('UTC-') || upper.startsWith('GMT+') || upper.startsWith('GMT-')
  if (signed || prefixed) {
    return t(
      `时区 "${timezone}" 是固定 UTC 偏移，不是 IANA 时区；请使用 Asia/Shanghai 这样的时区名称`,
      `timezone "${timezone}" is a fixed UTC offset, not an IANA zone; use a zone name such as Asia/Shanghai`,
    )
  }
  if (trimmed === '') {
    return t(
      `时区 "${timezone}" 为空；需要 UTC 或 Asia/Shanghai 这样的 IANA 时区`,
      `timezone "${timezone}" is empty; an IANA zone such as UTC or Asia/Shanghai is required`,
    )
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
    return null
  } catch {
    return t(
      `时区 "${timezone}" 不是当前运行时认识的 IANA 时区`,
      `timezone "${timezone}" is not an IANA zone this runtime knows`,
    )
  }
}

function parseNumber(text: string, label: Label, min: number, max: number, t: Translate): { ok: true; value: number } | { ok: false; reason: string } {
  if (!/^\d+$/.test(text)) {
    return fail(t(
      `${label.zh}字段 "${text}" 不是数字；不支持月份、星期名称和扩展语法`,
      `${label.en} field "${text}" is not a number; named months, weekdays and extensions are not supported`,
    ))
  }
  const value = Number(text)
  if (value < min || value > max) {
    return fail(t(
      `${label.zh}字段 "${text}" 超出 ${min}-${max}`,
      `${label.en} field "${text}" is outside ${min}-${max}`,
    ))
  }
  return { ok: true, value }
}

interface FieldParse {
  ok: boolean
  values: number[]
  wildcard: boolean
  reason: string
}

function parseField(raw: string, label: Label, min: number, max: number, t: Translate): FieldParse {
  const denied = (reason: string): FieldParse => ({ ok: false, values: [], wildcard: false, reason })
  const values = new Set<number>()
  // #2016: Vixie counts any field that starts with `*` on the star side, so
  // `*/2` is a star with a step, not a restricted range.
  const wildcard = raw.startsWith('*')
  for (const part of raw.split(',')) {
    if (part === '') {
      return denied(t(
        `${label.zh}字段 "${raw}" 含有空元素`,
        `${label.en} field "${raw}" has an empty element`,
      ))
    }
    const pieces = part.split('/')
    if (pieces.length > 2) {
      return denied(t(
        `${label.zh}元素 "${part}" 含有多个步长`,
        `${label.en} element "${part}" has more than one step`,
      ))
    }
    const rangeText = pieces[0] ?? ''
    const stepText = pieces[1]
    let step = 1
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) {
        return denied(t(
          `${label.zh}元素 "${part}" 的步长必须是正数`,
          `${label.en} step in "${part}" must be a positive number`,
        ))
      }
      step = Number(stepText)
    }
    let low: number
    let high: number
    if (rangeText === '*') {
      low = min
      high = max
    } else if (rangeText.includes('-')) {
      const bounds = rangeText.split('-')
      if (bounds.length !== 2) {
        return denied(t(
          `${label.zh}范围 "${rangeText}" 不是低-高对`,
          `${label.en} range "${rangeText}" is not a low-high pair`,
        ))
      }
      const lowerText = bounds[0] ?? ''
      const upperText = bounds[1] ?? ''
      const lower = parseNumber(lowerText, label, min, max, t)
      if (!lower.ok) return denied(lower.reason)
      const upper = parseNumber(upperText, label, min, max, t)
      if (!upper.ok) return denied(upper.reason)
      if (lower.value > upper.value) {
        return denied(t(
          `${label.zh}范围 "${rangeText}" 是倒序的`,
          `${label.en} range "${rangeText}" runs backwards`,
        ))
      }
      low = lower.value
      high = upper.value
    } else {
      const single = parseNumber(rangeText, label, min, max, t)
      if (!single.ok) return denied(single.reason)
      low = single.value
      // In Vixie cron `5/10` is "start at 5, step 10 through the end of the
      // field" — 5,15,25,35,45,55 — not "5 only". Without a step it is one value.
      high = stepText === undefined ? single.value : max
    }
    for (let value = low; value <= high; value += step) values.add(value)
  }
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) {
    return denied(t(
      `${label.zh}字段 "${raw}" 没有选中任何值`,
      `${label.en} field "${raw}" selects nothing`,
    ))
  }
  return { ok: true, values: sorted, wildcard, reason: '' }
}

function parseCron(expression: string, t: Translate = ENGLISH): { ok: true; fields: CronFields } | { ok: false; reason: string } {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) {
    if (parts.length > 5) {
      return fail(t(
        `cron 表达式有五个字段；"${expression}" 有 ${parts.length} 个，而六字段形式意味着开头多一个秒字段，暂不支持`,
        `a cron expression is five fields; "${expression}" has ${parts.length}, and a six-field form means a leading seconds field, which is not supported`,
      ))
    }
    return fail(t(
      `cron 表达式有五个字段；"${expression}" 只有 ${parts.length} 个，字段不足`,
      `a cron expression is five fields; "${expression}" has ${parts.length}, so fields are missing`,
    ))
  }
  const minute = parts[0] ?? ''
  const hour = parts[1] ?? ''
  const dayOfMonth = parts[2] ?? ''
  const month = parts[3] ?? ''
  const dayOfWeek = parts[4] ?? ''
  const minutes = parseField(minute, { zh: '分钟', en: 'minute' }, 0, 59, t)
  if (!minutes.ok) return fail(minutes.reason)
  const hours = parseField(hour, { zh: '小时', en: 'hour' }, 0, 23, t)
  if (!hours.ok) return fail(hours.reason)
  const dom = parseField(dayOfMonth, { zh: '日', en: 'day-of-month' }, 1, 31, t)
  if (!dom.ok) return fail(dom.reason)
  const months = parseField(month, { zh: '月', en: 'month' }, 1, 12, t)
  if (!months.ok) return fail(months.reason)
  // 7 is Sunday in the cron dialect operators type; normalise it to 0 so the
  // rest of the module only ever sees 0-6 (JS `getUTCDay()` numbering).
  const dow = parseField(dayOfWeek, { zh: '星期', en: 'day-of-week' }, 0, 7, t)
  if (!dow.ok) return fail(dow.reason)
  const daysOfWeek = [...new Set(dow.values.map((value) => (value === 7 ? 0 : value)))].sort((a, b) => a - b)
  return {
    ok: true,
    fields: {
      minutes: minutes.values,
      hours: hours.values,
      daysOfMonth: dom.values,
      months: months.values,
      daysOfWeek,
      domWildcard: dom.wildcard,
      dowWildcard: dow.wildcard,
    },
  }
}

export function parseSchedule(input: ScheduleInput, t: Translate = ENGLISH): ScheduleParse {
  const startAt = input.startAt ?? null
  const endAt = input.endAt ?? null
  if (startAt !== null && !Number.isFinite(startAt)) {
    return fail(t('start_at 必须是有限的时间点', 'start_at must be a finite instant'))
  }
  if (endAt !== null && !Number.isFinite(endAt)) {
    return fail(t('end_at 必须是有限的时间点', 'end_at must be a finite instant'))
  }
  if (startAt !== null && endAt !== null && endAt <= startAt) {
    return fail(t('end_at 必须晚于 start_at', 'end_at must be after start_at'))
  }

  if ('cron' in input) {
    const zoneProblem = timezoneProblem(input.timezone, t)
    if (zoneProblem !== null) return fail(zoneProblem)
    const parsed = parseCron(input.cron, t)
    if (!parsed.ok) return fail(parsed.reason)
    return { ok: true, schedule: { kind: 'cron', expression: input.cron.trim(), timezone: input.timezone, startAt, endAt } }
  }

  const everyMs = input.everyMs
  if (!Number.isFinite(everyMs) || !Number.isInteger(everyMs) || everyMs < MINUTE) {
    return fail(t(
      `everyMs ${String(everyMs)} 必须是整数毫秒，且至少一分钟`,
      `everyMs ${String(everyMs)} must be a whole number of milliseconds, at least one minute`,
    ))
  }
  if (everyMs > MAX_INTERVAL) {
    return fail(t(
      `everyMs ${everyMs} 超过 30 天的最长间隔`,
      `everyMs ${everyMs} is longer than the 30-day maximum interval`,
    ))
  }
  return { ok: true, schedule: { kind: 'interval', everyMs, startAt, endAt } }
}

export interface WallTime {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

// The next instant and, on the way there, the local times that did not exist.
// `nextTime` keeps answering one instant; `nextOccurrence` is what a preview
// needs so it can show a spring-forward skip instead of hiding it.
export interface NextOccurrence {
  at: number | null
  skipped: WallTime[]
}

// A whole day can be missing (`Pacific/Apia`, 2011-12-30), and an hourly cron
// would then list 24 skipped wall times per day. The preview needs to say that a
// skip happened, not to enumerate every minute of it.
const MAX_SKIPPED = 8

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timezone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timezone)
  if (cached !== undefined) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
  formatters.set(timezone, formatter)
  return formatter
}

// The zone's wall clock at an instant, as numbers. `hourCycle: 'h23'` is what
// keeps midnight `00` instead of `24`.
function wallPartsAt(timezone: string, instant: number): WallTime {
  const parts = formatterFor(timezone).formatToParts(new Date(instant))
  const read = (type: string): number => {
    const part = parts.find((candidate) => candidate.type === type)
    return part === undefined ? 0 : Number(part.value)
  }
  return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour'), minute: read('minute') }
}

function minuteAligned(instant: number): number {
  return instant - (((instant % MINUTE) + MINUTE) % MINUTE)
}

// The zone offset at an instant: wall clock read as UTC minus the instant.
function offsetAt(timezone: string, instant: number): number {
  const aligned = minuteAligned(instant)
  const parts = wallPartsAt(timezone, aligned)
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) - aligned
}

// The earliest instant whose wall clock in the zone is the given local time.
// `undefined` means the local time does not exist that day (the spring-forward
// gap). For a repeated local time the earlier of the two instants wins, which is
// what makes a fall-back run happen once.
function instantForWall(timezone: string, wall: WallTime): number | undefined {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute)
  const offsets = new Set<number>()
  for (const probe of [guess - 26 * 3_600_000, guess, guess + 26 * 3_600_000]) offsets.add(offsetAt(timezone, probe))
  let best: number | undefined
  for (const offset of offsets) {
    const candidate = guess - offset
    const actual = wallPartsAt(timezone, candidate)
    if (actual.year !== wall.year || actual.month !== wall.month || actual.day !== wall.day) continue
    if (actual.hour !== wall.hour || actual.minute !== wall.minute) continue
    if (best === undefined || candidate < best) best = candidate
  }
  return best
}

function weekdayOf(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay()
}

function addDays(year: number, month: number, day: number, days: number): WallTime {
  const shifted = new Date(Date.UTC(year, month - 1, day) + days * DAY)
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate(), hour: 0, minute: 0 }
}

function dayMatches(fields: CronFields, year: number, month: number, day: number): boolean {
  if (!fields.months.includes(month)) return false
  const domMatches = fields.daysOfMonth.includes(day)
  const dowMatches = fields.daysOfWeek.includes(weekdayOf(year, month, day))
  // Standard cron semantics: a field that starts with `*` is on the star side
  // even when it carries a step. With either side there both day fields must
  // match; only two restricted fields use OR.
  if (fields.domWildcard || fields.dowWildcard) return domMatches && dowMatches
  return domMatches || dowMatches
}

function nextInterval(schedule: IntervalSchedule, from: number): NextOccurrence {
  const startAt = schedule.startAt
  const endAt = schedule.endAt
  let candidate: number
  if (startAt !== null && from < startAt) {
    candidate = startAt
  } else if (startAt === null) {
    // Anchored to the epoch, not to `from`. `from + everyMs` (or a minute-aligned
    // version of it) makes the gap depend on where the caller polled: a 90-second
    // interval drifts to 60-second gaps and a sub-minute remainder is truncated
    // away. Whole multiples keep every gap exactly `everyMs`, so the sequence is
    // the same no matter who asks or how often.
    candidate = (Math.floor(from / schedule.everyMs) + 1) * schedule.everyMs
  } else {
    candidate = startAt + (Math.floor((from - startAt) / schedule.everyMs) + 1) * schedule.everyMs
  }
  if (endAt !== null && candidate >= endAt) return { at: null, skipped: [] }
  return { at: candidate, skipped: [] }
}

function nextCron(schedule: CronSchedule, from: number): NextOccurrence {
  const skipped: WallTime[] = []
  const parsed = parseCron(schedule.expression)
  if (!parsed.ok) return { at: null, skipped }
  const fields = parsed.fields
  const startAt = schedule.startAt
  const endAt = schedule.endAt
  const cursor = startAt !== null && startAt > from ? startAt : from
  if (endAt !== null && cursor >= endAt) return { at: null, skipped }
  // `from` is the exclusive side of the boundary and `start_at` the inclusive
  // one: strictly after `from`, so a caller that passes the instant it dispatched
  // cannot be handed the same instant again, and an occurrence that falls exactly
  // on `start_at` is inside the window and is the next run.
  const first = wallPartsAt(schedule.timezone, cursor)
  for (let offset = 0; offset < MAX_DAYS; offset += 1) {
    const day = addDays(first.year, first.month, first.day, offset)
    if (!dayMatches(fields, day.year, day.month, day.day)) continue
    for (const hour of fields.hours) {
      if (offset === 0 && hour < first.hour) continue
      for (const minute of fields.minutes) {
        // On the first day the search starts at `cursor`: a wall time strictly
        // before it is behind us, while one on the same minute is not, because
        // `cursor` can be `start_at` and that occurrence opens the window. The
        // `instant <= from` test below keeps `from` exclusive, so the minute at
        // `cursor` is returned only when `cursor` is `start_at` and `from` is
        // earlier. On later days the whole day is in play.
        if (offset === 0 && (hour < first.hour || (hour === first.hour && minute < first.minute))) continue
        const instant = instantForWall(schedule.timezone, { ...day, hour, minute })
        // No instant: the local time does not exist that day. Skipped, not moved.
        // Recorded so a preview can say so, because a person reading two runs a
        // day apart should see the gap rather than a silent jump.
        if (instant === undefined) {
          if (skipped.length < MAX_SKIPPED) skipped.push({ ...day, hour, minute })
          continue
        }
        if (instant <= from) continue
        if (startAt !== null && instant < startAt) continue
        if (endAt !== null && instant >= endAt) return { at: null, skipped }
        return { at: instant, skipped }
      }
    }
  }
  return { at: null, skipped }
}

export function nextOccurrence(schedule: Schedule, from: number): NextOccurrence {
  if (!Number.isFinite(from)) return { at: null, skipped: [] }
  return schedule.kind === 'interval' ? nextInterval(schedule, from) : nextCron(schedule, from)
}

// The one instant a caller acts on. The preview uses `nextOccurrence` because it
// also needs the wall times that were skipped.
export function nextTime(schedule: Schedule, from: number): number | null {
  return nextOccurrence(schedule, from).at
}
