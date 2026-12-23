// #2095, #2097: a stored counter is written as `String(n)` for a non-negative
// integer. `Number()` alone accepts hex, exponents, fractions and negatives, so
// a corrupt value could cap a budget early or widen it. Only a canonical decimal
// non-negative integer is a count; everything else counts as zero, with
// surrounding whitespace ignored.
export function parseCounter(value: string | undefined): number {
  const trimmed = (value ?? '').trim()
  if (!/^\d+$/.test(trimmed)) return 0
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}
