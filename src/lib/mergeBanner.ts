// #1567: `mergeCleanPrs` used to collapse every gate refusal onto one wide clause,
// so a batch merge told the owner "跳过 N 个（未通过合并检查）" whether the gate had
// refused on ownership, on branch protection, on a missing required check, on a
// closed pull request or on a transport failure. The refusal site already knows
// which of those it took, so it names the family on the way out and the banner
// reads it instead of parsing the sentence back out of `message`.
import type { EnqueueRefusalCode } from './failure.js'

/// The family a `tryMerge` refusal belongs to. It is not a refusal code: the
/// codes in `src/lib/failure.ts` decide what the *enqueue* path tells a user, and
/// this one only decides which clause a batch banner prints.
export type MergeSkipGate = 'ownership' | 'protection' | 'checks' | 'not-open' | 'transport'

export type MergeSkip = {
  jobId: string
  message: string
  reason: 'job-state' | 'gate'
  code?: EnqueueRefusalCode
  gate?: MergeSkipGate
}

const GATE_CLAUSE: Record<MergeSkipGate, string> = {
  ownership: '负责人还没有批准合并',
  protection: '读不到 branch protection',
  checks: '缺少 required checks',
  'not-open': 'PR 不是 open 状态',
  transport: '合并结果传输失败',
}

// Fixed order, so the same batch always renders the same sentence and a test can
// pin it. Every entry of `skipped` lands in exactly one clause; the sum of the
// counts is the length of the array.
const GATE_ORDER: MergeSkipGate[] = ['ownership', 'protection', 'checks', 'not-open', 'transport']

/// The banner the delivery route redirects with. `skipped` is passed whole so the
/// caller cannot drop an entry between counting and rendering.
export function mergeCleanMessage(mergedCount: number, skipped: MergeSkip[]): string {
  const counts = new Map<string, number>()
  for (const entry of skipped) {
    const key = entry.reason === 'job-state' ? 'job-state' : (entry.gate ?? 'other')
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const parts: string[] = []
  const jobState = counts.get('job-state') ?? 0
  if (jobState > 0) parts.push(`跳过 ${jobState} 个（最新任务还没有成功）`)
  for (const gate of GATE_ORDER) {
    const count = counts.get(gate) ?? 0
    if (count > 0) parts.push(`跳过 ${count} 个（${GATE_CLAUSE[gate]}）`)
  }
  // A coded refusal without a family, or a refusal this list has never seen,
  // keeps the wide sentence: it is still counted and still visible.
  const other = counts.get('other') ?? 0
  if (other > 0) parts.push(`跳过 ${other} 个（未通过合并检查）`)
  return `已合并 ${mergedCount} 个 PR${parts.length === 0 ? '' : `，${parts.join('，')}`}`
}
