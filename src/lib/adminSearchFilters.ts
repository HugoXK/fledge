// #1670: one reader for the seven bounded filters the admin search page and its
// two CSV exports share. The old routes each sliced a value to a fixed length
// and ran SQL on the prefix: a pasted 250-character error could never match its
// own text again, and a truncated `action` widened a prefix match instead of
// narrowing it. The caps live here, so the page and both exports cannot drift,
// and an over-long value is refused by name before any count or row is read.

export const ADMIN_FILTER_LIMITS = {
  q: 200,
  action: 80,
  status: 30,
  kind: 30,
  priority: 10,
  from: 20,
  to: 20,
} as const

export type AdminFilterField = keyof typeof ADMIN_FILTER_LIMITS

export interface AdminSearchFilters {
  q: string
  action: string
  status: string
  kind: string
  priority: string
  from: string
  to: string
}

export type ParsedAdminSearchFilters =
  | { ok: true; filters: AdminSearchFilters }
  | { ok: false; field: AdminFilterField; limit: number; value: string }

const FIELDS = Object.keys(ADMIN_FILTER_LIMITS) as AdminFilterField[]

/**
 * An absent or empty value is "no filter" (#1662), and a value within its cap is
 * returned unchanged so the existing `=` / prefix-LIKE / date readers keep their
 * semantics. Only an over-long value is refused, with the field and the cap.
 */
export function parseAdminSearchFilters(raw: Partial<Record<AdminFilterField, string | undefined>>): ParsedAdminSearchFilters {
  const filters: AdminSearchFilters = { q: '', action: '', status: '', kind: '', priority: '', from: '', to: '' }
  for (const field of FIELDS) {
    const value = raw[field] ?? ''
    const limit = ADMIN_FILTER_LIMITS[field]
    if (value.length > limit) return { ok: false, field, limit, value }
    filters[field] = value
  }
  return { ok: true, filters }
}
