import { parseFindings, type ReportedFinding } from './securityFindings.js'
import type { RedTestDecision, RedTestEvidence, RedTestRun } from './redTest.js'

export interface Evidence {
  scope?: string
  acceptance?: string
  testPlan?: string
  testRed?: string
  testGreen?: string
  tests?: string
  checks?: string
  files?: number
  risk?: string
  rollback?: string
  //: #379: the security findings this job reports, already bounded and
  //: validated. Reported ids only — the ledger behind them is not GitHub's
  //: alert store, and an id missing from one report proves nothing.
  findings?: ReportedFinding[]
  findingsDropped?: number
  findingsDismissedRefused?: number
  // #1040: the classified base run and the maintainer's answer to it. Both are
  // written by the server, so the page reads the record back instead of
  // re-deriving it from the prose.
  redTest?: RedTestEvidence
  redTestDecision?: RedTestDecision
  // #1392: the sha256 of the effective policy the job ran under, when the
  // policy documents switch was on. Written by the server on a guard refusal, so
  // "why was this path refused" is answered from the row.
  policyHash?: string
}

const RISK = new Set(['low', 'medium', 'high', 'unknown'])
const VERDICTS = new Set(['red', 'passed', 'unverified'])
const SIGNATURES = new Set(['assertion', 'thrown', 'compile', 'missing-module', 'environment', 'timeout', 'skipped', 'flaky', 'unknown', 'passed', 'base-mismatch'])
// The record keeps a digest, never the output; the run that is parsed here is
// bounded at the same size so a hostile payload cannot carry more.
const RUN_OUTPUT_LIMIT = 20_000

function text(value: unknown, limit = 500): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().slice(0, limit)
  return trimmed === '' ? undefined : trimmed
}

// #1040: the base run arrives from the agent, so every field is bounded and a
// value that cannot be a run is dropped rather than guessed.
export function parseRedTestRun(value: unknown): RedTestRun | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const command = text(raw.command, 300)
  const baseSha = text(raw.baseSha, 100)
  const exitCode = typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode) ? Math.trunc(raw.exitCode) : null
  if (command === undefined || baseSha === undefined || exitCode === null) return null
  return {
    command,
    baseSha,
    exitCode,
    output: typeof raw.output === 'string' ? raw.output.slice(0, RUN_OUTPUT_LIMIT) : '',
    ...(raw.skipped === true ? { skipped: true } : {}),
    ...(raw.timedOut === true ? { timedOut: true } : {}),
  }
}

function parseRedTestEvidence(value: unknown): RedTestEvidence | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const command = text(raw.command, 300)
  const baseSha = text(raw.baseSha, 100)
  const signature = text(raw.signature, 40)
  const reason = text(raw.reason, 300)
  const outputSha256 = typeof raw.outputSha256 === 'string' && /^[0-9a-f]{64}$/.test(raw.outputSha256) ? raw.outputSha256 : null
  const exitCode = typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode) ? Math.trunc(raw.exitCode) : null
  if (command === undefined || baseSha === undefined || signature === undefined || reason === undefined || outputSha256 === null || exitCode === null) return null
  if (typeof raw.verdict !== 'string' || !VERDICTS.has(raw.verdict) || !SIGNATURES.has(signature)) return null
  return {
    command,
    baseSha,
    exitCode,
    verdict: raw.verdict as RedTestEvidence['verdict'],
    signature,
    reason,
    outputSha256,
    flaky: raw.flaky === true,
  }
}

function parseRedTestDecision(value: unknown): RedTestDecision | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const decision = raw.decision === 'confirmed' || raw.decision === 'challenged' ? raw.decision : null
  const by = text(raw.by, 100)
  const at = text(raw.at, 40)
  if (decision === null || by === undefined || at === undefined) return null
  return { decision, note: text(raw.note, 300) ?? '', by, at }
}

export function parseEvidence(value: unknown): Evidence | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const out: Evidence = {}
  const scope = text(raw.scope, 2000)
  const acceptance = text(raw.acceptance, 2000)
  const testPlan = text(raw.testPlan, 1000)
  const testRed = text(raw.testRed, 1000)
  const testGreen = text(raw.testGreen, 1000)
  const tests = text(raw.tests)
  const checks = text(raw.checks)
  const rollback = text(raw.rollback)
  const risk = text(raw.risk, 20)?.toLowerCase()
  const files = typeof raw.files === 'number' && Number.isFinite(raw.files) ? Math.max(0, Math.round(raw.files)) : undefined
  // #379: a malformed list is counted, not silently empty: a job whose findings
  // were all refused must not look like a job that found nothing.
  const parsedFindings = parseFindings(raw.findings)
  const redTest = parseRedTestEvidence(raw.redTest)
  const redTestDecision = parseRedTestDecision(raw.redTestDecision)
  if (scope !== undefined) out.scope = scope
  if (acceptance !== undefined) out.acceptance = acceptance
  if (testPlan !== undefined) out.testPlan = testPlan
  if (testRed !== undefined) out.testRed = testRed
  if (testGreen !== undefined) out.testGreen = testGreen
  if (tests !== undefined) out.tests = tests
  if (checks !== undefined) out.checks = checks
  if (rollback !== undefined) out.rollback = rollback
  if (files !== undefined) out.files = files
  if (risk !== undefined && RISK.has(risk)) out.risk = risk
  if (parsedFindings.findings.length > 0) out.findings = parsedFindings.findings
  if (parsedFindings.dropped > 0) out.findingsDropped = parsedFindings.dropped
  if (parsedFindings.refusedDismissals > 0) out.findingsDismissedRefused = parsedFindings.refusedDismissals
  if (redTest !== null) out.redTest = redTest
  if (redTestDecision !== null) out.redTestDecision = redTestDecision
  if (typeof raw.policyHash === 'string' && /^[0-9a-f]{64}$/.test(raw.policyHash)) out.policyHash = raw.policyHash
  return Object.keys(out).length === 0 ? null : out
}

/**
 * The refusal record (#1392). With the switch off the job has no digest and the
 * record is returned exactly as it was — a refusal that claims a policy it never
 * resolved would be worse than no record at all. With a digest the rest of the
 * record is kept as stored: the keys the parser does not know are not this
 * function's to drop.
 */
export function withPolicyHash(evidenceJson: string | null, policyHash: string | null): string | null {
  if (policyHash === null || !/^[0-9a-f]{64}$/.test(policyHash)) return evidenceJson
  let existing: Record<string, unknown> = {}
  if (evidenceJson !== null && evidenceJson !== '') {
    try {
      const parsed: unknown = JSON.parse(evidenceJson)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>
    } catch {
      // #1428 N4: a corrupt `evidence_json` cannot be preserved — it does not
      // parse, so there is no key to keep — and the digest is the reason this
      // write exists. It starts from an empty record, and the loss stays visible:
      // the row then carries `policyHash` alone instead of the keys the old value
      // may have had, which is the difference between "nothing was dropped" and
      // "this record was rebuilt".
      existing = {}
    }
  }
  return JSON.stringify({ ...existing, policyHash })
}

export function parseEvidenceJson(value: string | null): Evidence | null {
  if (value === null || value === '') return null
  try {
    return parseEvidence(JSON.parse(value))
  } catch {
    return null
  }
}
