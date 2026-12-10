import test from 'node:test'
import assert from 'node:assert/strict'
import { dayEnd, dayStart, parseCalendarDay, parseWindowDays } from '../src/lib/queryRange.js'

test('a window is only the two values the console offers', () => {
  assert.equal(parseWindowDays(undefined, 7), 7)
  assert.equal(parseWindowDays('', 30), 30)
  assert.equal(parseWindowDays('7', 30), 7)
  assert.equal(parseWindowDays('30', 7), 30)
  // Anything else is refused by name rather than read as its nearest value.
  assert.equal(parseWindowDays('14', 7), 'invalid')
  assert.equal(parseWindowDays(' 7', 7), 'invalid')
  assert.equal(parseWindowDays('07', 30), 'invalid')
})

test('a calendar day is a real day, not a date-shaped string', () => {
  assert.equal(parseCalendarDay(undefined), undefined)
  assert.equal(parseCalendarDay('2026-12-10'), '2026-12-10')
  assert.equal(parseCalendarDay('2024-02-29'), '2024-02-29')
  assert.equal(parseCalendarDay('1970-01-01'), '1970-01-01')
  // A shape that is not a calendar day, and a day that does not exist.
  assert.equal(parseCalendarDay('2026-02-29'), 'invalid')
  assert.equal(parseCalendarDay('2026-13-45'), 'invalid')
  assert.equal(parseCalendarDay('2026-00-10'), 'invalid')
  assert.equal(parseCalendarDay('2026-04-31'), 'invalid')
  assert.equal(parseCalendarDay('2026-1-01'), 'invalid')
  assert.equal(parseCalendarDay('20261210'), 'invalid')
  assert.equal(parseCalendarDay(''), 'invalid')
})

// A four-digit year is a year, not an offset into the 20th century. `Date.UTC`
// maps years 0-99 onto 1900-1999, so every real day in the first century used to
// compare unequal to itself and be refused as "not a calendar day".
test('a real day before the year 100 is a day, not an invalid shape', () => {
  assert.equal(parseCalendarDay('0001-01-01'), '0001-01-01')
  assert.equal(parseCalendarDay('0050-06-15'), '0050-06-15')
  assert.equal(parseCalendarDay('0096-02-29'), '0096-02-29')
  assert.equal(parseCalendarDay('0099-12-31'), '0099-12-31')
  // 0097 is not a leap year, so February 29 is still refused.
  assert.equal(parseCalendarDay('0097-02-29'), 'invalid')
  // The century rule still holds on both sides of 100.
  assert.equal(parseCalendarDay('0100-02-29'), 'invalid')
  assert.equal(parseCalendarDay('0400-02-29'), '0400-02-29')
})

test('a calendar day becomes the whole UTC day it names', () => {
  assert.equal(dayStart('2026-12-10'), '2026-12-10T00:00:00.000Z')
  assert.equal(dayEnd('2026-12-10'), '2026-12-10T23:59:59.999Z')
})
