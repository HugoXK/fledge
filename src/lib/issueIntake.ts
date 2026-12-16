import type { WorkItemState } from './workItems.js'

// The same ladder as src/lib/priority.ts: P0=30, P1=20, P2=10, P3=0.
// `priority:P0`-`priority:P3` are the canonical labels; the legacy
// high/medium/low and bare p0-p3 aliases keep their meaning.
const HIGH = new Set(['p0', 'priority:p0', 'prio:p0', 'priority:high', 'prio:high', 'high'])
const MEDIUM = new Set(['p1', 'priority:p1', 'prio:p1', 'priority:medium', 'prio:medium', 'medium'])
const LOW = new Set(['p2', 'priority:p2', 'prio:p2', 'priority:low', 'prio:low', 'low'])
// p3 / priority:p3 / prio:p3 and unmatched labels fall through to 0 (P3).

function lower(labels: string[]): string[] {
  return labels.map((label) => label.trim().toLowerCase())
}

export function issuePriority(labels: string[]): number {
  const values = lower(labels)
  if (values.some((label) => HIGH.has(label))) return 30
  if (values.some((label) => MEDIUM.has(label))) return 20
  if (values.some((label) => LOW.has(label))) return 10
  return 0
}

export function issueState(labels: string[], closed: boolean): WorkItemState {
  if (closed) return 'closed'
  return lower(labels).includes('agent-ready') ? 'triaged' : 'proposed'
}

export function shouldTriage(labels: string[]): boolean {
  return lower(labels).includes('agent-ready')
}
