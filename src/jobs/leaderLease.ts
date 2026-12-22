// #1390: one process schedules. Leadership is a single row whose deadline is
// written and compared by SQLite, so every instance over one database reads the
// same clock, and a restart needs no coordination beyond the stored row.

import type { SettingsStore } from '../store.js'

/**
 * The platform cap, stored so every process over one database measures the same
 * number. `PLATFORM_MAX_ACTIVE_JOBS` is the seed: startup writes it into this row,
 * and the readers never consult the constant again.
 */
export const MAX_ACTIVE_JOBS_SETTING = 'runner.max_active_jobs'

/**
 * Three scheduler intervals. `Jobs.start()` ticks every 60s, so a single missed
 * tick must not hand leadership to another process; a process that has really
 * stopped misses all three and the next one takes over on its own.
 */
export const LEADER_LEASE_MS = 3 * 60_000

/** A stored value wins when it is a canonical decimal whole number of at least
 *  zero: zero is a real setting (admit nothing) and `atCapacity` reads it that
 *  way, so clamping it to one would quietly accept a job an operator meant to
 *  refuse. Surrounding whitespace is ignored; signs, fractions, exponents and
 *  radix prefixes are not decimal settings and fall back to the env seed. */
function usable(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined
  return parsed
}

/** The environment value is only a seed, and an unparsable one falls back to 1. */
function seedValue(fallback: number): number {
  return Number.isSafeInteger(fallback) ? Math.max(0, fallback) : 1
}

export function storedMaxActiveJobs(store: SettingsStore, fallback: number): number {
  return usable(store.getSetting(MAX_ACTIVE_JOBS_SETTING)) ?? seedValue(fallback)
}

/**
 * Writes the environment value into the row at startup. The row is the shared
 * number and the environment is the documented knob, so a restart re-seeds it
 * even when another process left a different value there; an operator's edit to
 * the row applies from the next tick until that restart. Returns the value it
 * wrote and the value that stood before it (undefined when the row was absent
 * or unreadable), so the caller can name a replacement instead of guessing.
 */
export function seedMaxActiveJobs(store: SettingsStore, fallback: number): { previous: number | undefined; seeded: number } {
  const previous = usable(store.getSetting(MAX_ACTIVE_JOBS_SETTING))
  const seeded = seedValue(fallback)
  store.setSetting(MAX_ACTIVE_JOBS_SETTING, String(seeded))
  return { previous, seeded }
}
