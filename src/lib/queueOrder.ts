import type { JobRow } from '../db.js'

/**
 * #1683: the queue's order has one home. The claimer read `priority DESC,
 * queue_seq ASC, id ASC`; the console read `priority DESC, created_at ASC` and
 * its comment asserted the claimer did the same. `queue_seq` is the arrival order
 * inside a priority level and `updateJob` re-issues it when the priority really
 * changes (#545), so after one raise and one drop a job's `created_at` and its
 * queue position disagree — and the page named the wrong row as next.
 *
 * Everything below derives from this one list: the `ORDER BY` text, the
 * per-repository "is that row ahead of me" SQL inside the claim, and the JS
 * comparator the pages render from.
 */
export const QUEUE_ORDER = [
  { column: 'priority', direction: 'DESC' },
  { column: 'queue_seq', direction: 'ASC' },
  { column: 'id', direction: 'ASC' },
] as const

type OrderKey = (typeof QUEUE_ORDER)[number]['column']

function qualified(column: string, alias: string): string {
  return alias === '' ? column : `${alias}.${column}`
}

/** The `ORDER BY` body the claimer and the queue listings both use. */
export function queueOrderBy(alias = ''): string {
  return QUEUE_ORDER.map((key) => `${qualified(key.column, alias)} ${key.direction}`).join(', ')
}

/**
 * "The row in `ahead` comes before the row in `behind`", as SQL, from the same
 * keys: a `DESC` key puts the larger value first, an `ASC` key the smaller one,
 * and the next key decides a tie.
 */
export function queueAheadSql(ahead: string, behind: string, index = 0): string {
  const key = QUEUE_ORDER[index]
  if (key === undefined) return '0'
  const operator = key.direction === 'DESC' ? '>' : '<'
  const before = `${qualified(key.column, ahead)} ${operator} ${qualified(key.column, behind)}`
  const next = index + 1
  if (next >= QUEUE_ORDER.length) return before
  return `${before} OR (${qualified(key.column, ahead)} = ${qualified(key.column, behind)} AND (${queueAheadSql(ahead, behind, next)}))`
}

function compareValue(column: OrderKey, a: JobRow, b: JobRow): number {
  if (column === 'id') return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  const left = column === 'priority' ? a.priority : a.queue_seq
  const right = column === 'priority' ? b.priority : b.queue_seq
  return left < right ? -1 : left > right ? 1 : 0
}

/** The same keys as a comparator: negative when `a` runs before `b`. */
export function compareQueued(a: JobRow, b: JobRow): number {
  for (const key of QUEUE_ORDER) {
    const order = compareValue(key.column, a, b)
    if (order !== 0) return key.direction === 'DESC' ? -order : order
  }
  return 0
}
