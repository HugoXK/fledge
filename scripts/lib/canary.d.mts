export type CanaryMetric =
  | 'success_rate'
  | 'merge_rate'
  | 'revert_rate'
  | 'review_score'
  | 'evidence_completeness'
  | 'cost_per_merged_pr'

export type CanaryDecision = 'promote' | 'rollback' | 'hold'

export interface CanaryConfig {
  windowDays: number
  minSamples: number
  tolerance: number
}

export interface CanaryPoint {
  value: number
  samples: number
}

export interface CanarySide {
  version: string
  metrics: Partial<Record<CanaryMetric, CanaryPoint>>
}

export type CanaryMetricVerdict = 'ok' | 'hold' | 'rollback'

export interface CanaryReason {
  metric: CanaryMetric
  verdict: CanaryMetricVerdict
  detail: string
}

export interface CanaryVerdict {
  verdict: CanaryDecision
  reasons: CanaryReason[]
  missing: CanaryMetric[]
  line: string
  stable: CanarySide
  candidate: CanarySide
}

export interface CanaryEvaluationRow {
  metric: string
  value: number
  samples: number
  created_at: string
}

export interface CanaryRun extends CanaryVerdict {
  artifact: string
  stableVersion: string
  candidateVersion: string
}

export declare const CANARY_METRICS: CanaryMetric[]

export declare function canaryDefaults(): CanaryConfig

/** Flag, then environment (`FLEDGE_CANARY_*`), then the compiled default. */
export declare function resolveCanaryConfig(args?: string[], env?: Record<string, string | undefined>): CanaryConfig

export declare function windowStart(now: string, windowDays: number): string

export declare function aggregateMetrics(
  rows: readonly CanaryEvaluationRow[],
  options: { now: string; windowDays: number },
): Partial<Record<CanaryMetric, CanaryPoint>>

export declare function canaryVerdict(input: { stable: CanarySide; candidate: CanarySide }, config: CanaryConfig): CanaryVerdict

export declare function runCanary(input: {
  dbPath: string
  artifact: string
  candidateVersion: string
  now: string
  config: CanaryConfig
}): CanaryRun
