// #1662 / #1665: the two query values the admin and dashboard surfaces read
// repeatedly. Both readers live here so a route can no longer grow a sixth copy
// of `=== '7' ? 7 : 30` or of "length 10 means a date".

export type WindowDays = 7 | 30

// An absent or empty value is the caller's default. Anything else must be one of
// the two offered windows: a person who types `14` is told so, not shown 7 or 30.
export function parseWindowDays(value: string | undefined, fallback: WindowDays): WindowDays | 'invalid' {
  if (value === undefined || value === '') return fallback
  return value === '7' ? 7 : value === '30' ? 30 : 'invalid'
}

const CALENDAR_DAY = /^(\d{4})-(\d{2})-(\d{2})$/

// A real calendar day, not a shape: `2026-13-45` matches the pattern but is not a
// date, and the SQL comparison would still answer (zero rows or every row).
export function parseCalendarDay(value: string | undefined): string | 'invalid' | undefined {
  if (value === undefined) return undefined
  const match = CALENDAR_DAY.exec(value)
  if (match === null) return 'invalid'
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const stamp = new Date(Date.UTC(year, month - 1, day))
  // `Date.UTC` reads a year below 100 as 1900+year, so 0001-01-01 became
  // 1901-01-01 and every real day in the first century was refused as a
  // non-date. The two-digit-year mapping is a Date constructor rule, not a leap
  // rule, so setting the year back keeps the day arithmetic `Date` is trusted for.
  if (year < 100) stamp.setUTCFullYear(year)
  if (stamp.getUTCFullYear() !== year || stamp.getUTCMonth() !== month - 1 || stamp.getUTCDate() !== day) return 'invalid'
  return value
}

export function dayStart(day: string): string {
  return `${day}T00:00:00.000Z`
}

export function dayEnd(day: string): string {
  return `${day}T23:59:59.999Z`
}
