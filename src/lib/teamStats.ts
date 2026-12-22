import { ATTRIBUTION_FIELDS } from './attribution.js'
import type { Attribution, AttributionGround, AttributionGroundState, AttributionGroundStep } from './attribution.js'

export interface TeamStat {
  role: string
  calls: number
}

export function observedAttribution(stats: TeamStat[]): Attribution | null {
  const calls = (role: string): number => stats.find((entry) => entry.role === role)?.calls ?? 0
  const out: Attribution = {}
  if (calls('lead') > 0) out.claimedBy = 'Lead'
  if (calls('product') > 0) {
    out.claimedBy = out.claimedBy ?? 'Product'
    out.writtenBy = 'Product'
  }
  if (calls('dev1') > 0) out.implementedBy = 'Dev-1'
  else if (calls('dev2') > 0) out.implementedBy = 'Dev-2'
  if (calls('test') > 0) out.testedBy = 'Test'
  if (calls('reviewer') > 0) out.reviewedBy = 'Reviewer'
  else if (calls('security') > 0) out.reviewedBy = 'Security'
  return Object.keys(out).length === 0 ? null : out
}

export function observedRoles(stats: TeamStat[]): string[] {
  return stats.filter((entry) => entry.calls > 0).map((entry) => entry.role)
}

// #368: pair what the job claimed with what the instance saw, per attribution
// key, and never let one replace the other. `stats === null` means no instance
// observed this job, which is `no-observation`: the claim is unverified, not
// false, and not proven. Presence is the whole claim the call counts can carry —
// they say a seat worked, never that it wrote a file.
export function groundAttribution(claimed: Attribution | null, stats: TeamStat[] | null): AttributionGround {
  const observed = stats === null ? null : observedAttribution(stats)
  const steps: AttributionGroundStep[] = []
  for (const field of ATTRIBUTION_FIELDS) {
    const claim = claimed?.[field.key] ?? null
    const seen = observed?.[field.key] ?? null
    if (claim === null && seen === null) continue
    const state: AttributionGroundState = stats === null
      ? 'no-observation'
      : seen !== null && (claim === null || seen === claim) ? 'grounded' : 'unobserved'
    steps.push({ key: field.key, claimed: claim, observed: seen, state })
  }
  return { steps }
}

// #1186 stores the answer for new rows; a row written before that column existed
// still needs it. `captureTeamStats` used to write the observation over
// `attribution_json`, so a row carrying team stats holds the observed half there
// (grounded, unmarked) and a row without them holds a claim nothing checked. The
// job page and the dataset export both call this, so the reconstruction has one
// rule rather than one copy per reader.
export function reconstructAttributionGround(recorded: Attribution | null, observedOnly: boolean): AttributionGround | null {
  if (recorded === null) return null
  const steps: AttributionGroundStep[] = []
  for (const field of ATTRIBUTION_FIELDS) {
    const value = recorded[field.key]
    if (value === undefined) continue
    steps.push({
      key: field.key,
      claimed: observedOnly ? null : value,
      observed: value,
      state: observedOnly ? 'grounded' : 'no-observation',
    })
  }
  return steps.length === 0 ? null : { steps }
}

// Bridge snapshots and stored stats can outlive the process that wrote them.
// A timestamp outside the Date range or a negative/fractional call count is a
// corrupt value, not something the page should throw on or print verbatim.
const MAX_DATE_MS = 8.64e15

export function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS
}

export function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0
}

export interface JobTeamStatsEntry {
  role: string
  label: string
  calls: number
  activity: string
  tool: string
  step: string
  lastActivityAt: number | null
}

export function parseJobTeamStats(json: string | null): JobTeamStatsEntry[] | null {
  if (json === null) return null
  try {
    const parsed: unknown = JSON.parse(json)
    if (!Array.isArray(parsed)) return null
    const entries = parsed
      .filter((entry): entry is Record<string, unknown> =>
        entry !== null && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as Record<string, unknown>).role === 'string')
      .map((entry) => ({
        role: String(entry.role),
        label: typeof entry.label === 'string' ? entry.label : String(entry.role),
        calls: nonNegativeInteger(entry.calls) ? entry.calls : 0,
        activity: typeof entry.activity === 'string' ? entry.activity : 'idle',
        tool: typeof entry.tool === 'string' ? entry.tool : '',
        step: typeof entry.step === 'string' ? entry.step : '',
        lastActivityAt: validTimestamp(entry.lastActivityAt) ? entry.lastActivityAt : null,
      }))
    return entries.length === 0 ? null : entries
  } catch {
    return null
  }
}
