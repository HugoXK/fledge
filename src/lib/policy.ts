// #1391: guardrail policy documents. A repository row keeps carrying its own
// values; this module adds the user default and the resolver that decides which
// value wins, **field by field** rather than document by document — a repository
// that overrides only `deny_paths` still inherits the user's `allow_paths`.
//
// The slice ships dark: with `POLICY_DOCUMENTS=off` the resolver returns exactly
// the repository values the guard reads today, so the feature can land without a
// call-site change and without an observable difference.

import { checkPathGuard, matchingPattern } from './pathGuard.js'
import { parseRepoRole, type RepoRole } from './repoRole.js'
import { sha256Hex } from './secrets.js'
import { STAGE_MODES, type StageMode } from './stages.js'

export type PolicyDocumentsMode = 'off' | 'on'

/** The switch. An unknown value is `off`: a typo must not start enforcing. */
export function parsePolicyDocuments(raw: string): PolicyDocumentsMode {
  return raw.trim().toLowerCase() === 'on' ? 'on' : 'off'
}

/** The two fields this slice resolves; no other policy field is in scope. */
export interface PolicyFieldValues {
  allowPaths: string | null
  denyPaths: string | null
}

export interface ResolvePolicyInput {
  mode: PolicyDocumentsMode
  repository: PolicyFieldValues
  user: PolicyFieldValues
  defaults: PolicyFieldValues
}

/**
 * #1392: the repository half of the resolver, decided in one place because the
 * job guard and the repository page must agree on it. The document the settings
 * card saves — `policies(repo_id)`, the row the page resolves — is authoritative
 * when it exists; a repository that has never saved one falls back to the
 * operator columns it has always carried, so turning the switch on cannot
 * quietly widen a restriction that only the columns describe. With the switch
 * off the columns are returned unchanged and nothing else is read.
 */
export function repositoryPolicy(
  mode: PolicyDocumentsMode,
  document: PolicyFieldValues | undefined,
  columns: PolicyFieldValues,
): PolicyFieldValues {
  if (mode !== 'on') return { allowPaths: columns.allowPaths, denyPaths: columns.denyPaths }
  if (document === undefined) return { allowPaths: columns.allowPaths, denyPaths: columns.denyPaths }
  return { allowPaths: document.allowPaths, denyPaths: document.denyPaths }
}

function present(value: string | null): string | null {
  if (value === null) return null
  return value.trim() === '' ? null : value
}

/**
 * The value a field takes: repository, else the user default, else the compiled
 * default. An empty string counts as absent — that is what makes "empty inherits"
 * work, and it is also why the opt-out (a repository that wants *everything*
 * allowed) is a separate decision in `#1392` rather than an invention here.
 */
export function resolvePolicy(input: ResolvePolicyInput): PolicyFieldValues {
  if (input.mode === 'off') {
    return { allowPaths: input.repository.allowPaths, denyPaths: input.repository.denyPaths }
  }
  return {
    allowPaths: present(input.repository.allowPaths) ?? present(input.user.allowPaths) ?? input.defaults.allowPaths,
    denyPaths: present(input.repository.denyPaths) ?? present(input.user.denyPaths) ?? input.defaults.denyPaths,
  }
}

/** The per-plan narrowing a job carries beside the resolved pair. */
export interface GuardPolicyInput extends ResolvePolicyInput {
  plan: PolicyFieldValues
}

/**
 * The pair the job guard reads (#1392). The resolver decides what the repository
 * enforces; a plan that names its own value still wins, exactly as it did when
 * the guard read the row directly. With the switch off this is
 * `plan ?? repository`, the two expressions the call site used before, so the
 * off path is not merely equivalent — it is the same values.
 */
export function guardPolicy(input: GuardPolicyInput): PolicyFieldValues {
  const resolved = resolvePolicy(input)
  return {
    allowPaths: input.plan.allowPaths ?? resolved.allowPaths,
    denyPaths: input.plan.denyPaths ?? resolved.denyPaths,
  }
}

/**
 * The prefix of the canonical document the digest covers. It is part of the
 * hashed bytes so a future canonical form cannot produce the same digest as
 * this one.
 */
export const POLICY_HASH_PREFIX = 'policy-v1:'
export const POLICY_HASH_BUDGET_PREFIX = 'policy-v2:'
export const POLICY_HASH_STAGE_MERGE_PREFIX = 'policy-v3:'

/**
 * The effective policy's identity: `sha256('policy-v1:' + JSON.stringify({allow,
 * deny}))`, lowercase hex, 64 characters. The arrays are the patterns in the
 * order the resolver returned them — stored order, never sorted. Two operators
 * who wrote the same patterns in a different order wrote two documents, and the
 * digest has to say which one a job ran under.
 *
 * #1642: when a stage mode or merge method is resolved away from its compiled
 * default it joins a `policy-v3:` digest, so two jobs that ran under different
 * merge methods cannot share an identity. The `undefined` third argument keeps
 * every existing digest byte for byte, including the `policy-v2:` budget form.
 */
export function effectivePolicyHash(
  pair: { allow: string[]; deny: string[] },
  budgets?: ResolvedPolicyBudgets,
  stageMerge?: ResolvedPolicyStageMerge,
): string {
  // The budgeted digest uses its own prefix so a document from before this card
  // cannot hash equal to one after it, and the switch-off call site keeps
  // `policy-v1:` byte for byte.
  if (stageMerge !== undefined) {
    return sha256Hex(
      `${POLICY_HASH_STAGE_MERGE_PREFIX}${JSON.stringify({
        allow: pair.allow,
        deny: pair.deny,
        monthlyBudgetCny: budgets?.monthlyBudgetCny ?? 0,
        jobBudgetCny: budgets?.jobBudgetCny ?? 0,
        jobBudgetAction: budgets?.jobBudgetAction ?? 'alert',
        stageMode: stageMerge.stageMode,
        mergeMethod: stageMerge.mergeMethod,
      })}`,
    )
  }
  if (budgets === undefined) {
    return sha256Hex(`${POLICY_HASH_PREFIX}${JSON.stringify({ allow: pair.allow, deny: pair.deny })}`)
  }
  return sha256Hex(
    `${POLICY_HASH_BUDGET_PREFIX}${JSON.stringify({
      allow: pair.allow,
      deny: pair.deny,
      monthlyBudgetCny: budgets.monthlyBudgetCny,
      jobBudgetCny: budgets.jobBudgetCny,
      jobBudgetAction: budgets.jobBudgetAction,
    })}`,
  )
}

// #1647: the three budget numbers join the documents, and the card records the
// decision they carry — a default is a default, never a pool. Every function
// here replaces a value or refuses an input; nothing adds, divides or aggregates,
// because a shared pool would let one repository's spend change another's
// refusals, which is a different product with its own fairness question.
export interface PolicyBudgetValues {
  monthlyBudgetCny: number | null
  jobBudgetCny: number | null
  jobBudgetAction: string | null
}

export interface ResolvedPolicyBudgets {
  monthlyBudgetCny: number
  jobBudgetCny: number
  jobBudgetAction: string
}

export const BUDGET_ACTIONS = ['alert', 'pause', 'cancel'] as const
export type BudgetAction = (typeof BUDGET_ACTIONS)[number]

export interface ResolveBudgetInput {
  mode: PolicyDocumentsMode
  /** The `policies` row; a NULL field inherits. `undefined` means no document. */
  document: PolicyBudgetValues | undefined
  /** The repository's own columns, the values every job read before this card. */
  columns: { monthlyBudgetCny: number; jobBudgetCny: number; jobBudgetAction: string }
  user: PolicyBudgetValues
  defaults: ResolvedPolicyBudgets
}

function columnAmount(value: number): number | null {
  // Every repository row already carries 0, and the existing checks read 0 as
  // "no cap" (`src/jobs/service.ts` tests `capCny > 0`). A column at that value
  // is therefore unset, not a budget of zero; a document can still pin a real
  // zero, which is why this normalization belongs to the column half alone.
  return Number.isFinite(value) && value > 0 ? value : null
}

function columnAction(value: string): string | null {
  // Same reasoning for `'alert'`: it is the compiled default every row carries.
  // A document that means "alert" says so explicitly and keeps it.
  const trimmed = (value ?? '').trim()
  return trimmed === '' || trimmed === 'alert' ? null : trimmed
}

function documentAmount(value: number | null | undefined): number | null {
  return value === null || value === undefined ? null : value
}

function documentAction(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * The three numbers a job may start under. Precedence is per field, exactly like
 * the path pair: the repository document, then its own column, then the user
 * default, then the compiled default. With the switch off the repository columns
 * are returned unchanged, so turning the slice on cannot change a running budget
 * and turning it off cannot widen one.
 */
export function resolvePolicyBudgets(input: ResolveBudgetInput): ResolvedPolicyBudgets {
  if (input.mode !== 'on') {
    return {
      monthlyBudgetCny: input.columns.monthlyBudgetCny,
      jobBudgetCny: input.columns.jobBudgetCny,
      jobBudgetAction: input.columns.jobBudgetAction,
    }
  }
  const document = input.document
  return {
    monthlyBudgetCny:
      documentAmount(document?.monthlyBudgetCny)
      ?? columnAmount(input.columns.monthlyBudgetCny)
      ?? columnAmount(input.user.monthlyBudgetCny ?? 0)
      ?? input.defaults.monthlyBudgetCny,
    jobBudgetCny:
      documentAmount(document?.jobBudgetCny)
      ?? columnAmount(input.columns.jobBudgetCny)
      ?? columnAmount(input.user.jobBudgetCny ?? 0)
      ?? input.defaults.jobBudgetCny,
    jobBudgetAction:
      documentAction(document?.jobBudgetAction)
      ?? columnAction(input.columns.jobBudgetAction)
      ?? documentAction(input.user.jobBudgetAction)
      ?? input.defaults.jobBudgetAction,
  }
}

/** A document row as the surfaces pass it: the path pair plus the three numbers. */
export interface PolicyDocumentValues extends PolicyFieldValues, PolicyBudgetValues {}

// #1642: the stage mode and merge method join the documents under the same
// per-field rule the budgets use. They have compiled defaults on every
// repository row (`'off'` and `'squash'`), so a column at that value is "unset"
// rather than a choice; a document that means the default says so explicitly.
export interface PolicyStageMergeValues {
  stageMode: string | null
  mergeMethod: string | null
}

export interface ResolvedPolicyStageMerge {
  stageMode: string
  mergeMethod: string
}

export const MERGE_METHODS = ['squash', 'merge', 'rebase'] as const
export const COMPILED_STAGE_MERGE: ResolvedPolicyStageMerge = { stageMode: 'off', mergeMethod: 'squash' }

export interface ResolveStageMergeInput {
  mode: PolicyDocumentsMode
  /** The `policies` row; a NULL field inherits. `undefined` means no document. */
  document: PolicyStageMergeValues | undefined
  /** The repository's own columns, the values every job read before this card. */
  columns: ResolvedPolicyStageMerge
  user: PolicyStageMergeValues
  defaults: ResolvedPolicyStageMerge
}

function documentField(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function columnStageMode(value: string): string | null {
  const trimmed = (value ?? '').trim()
  return trimmed === '' || trimmed === COMPILED_STAGE_MERGE.stageMode ? null : trimmed
}

function columnMergeMethod(value: string): string | null {
  const trimmed = (value ?? '').trim()
  return trimmed === '' || trimmed === COMPILED_STAGE_MERGE.mergeMethod ? null : trimmed
}

/**
 * #1642: the stage mode and merge method a job runs under. Precedence is per
 * field, exactly like the budgets: the repository document, then a non-default
 * repository column, then the user default, then the compiled default. The
 * column step is what makes acceptance 3 true — an existing document with a
 * NULL field falls back to the repository's own value, not straight to the user
 * default — while acceptance 1 still works because a repository on `'squash'`
 * or `'off'` has not chosen anything and therefore inherits.
 */
export function resolvePolicyStageMerge(input: ResolveStageMergeInput): ResolvedPolicyStageMerge {
  if (input.mode !== 'on') {
    return { stageMode: input.columns.stageMode, mergeMethod: input.columns.mergeMethod }
  }
  return {
    stageMode:
      documentField(input.document?.stageMode)
      ?? columnStageMode(input.columns.stageMode)
      ?? documentField(input.user.stageMode)
      ?? input.defaults.stageMode,
    mergeMethod:
      documentField(input.document?.mergeMethod)
      ?? columnMergeMethod(input.columns.mergeMethod)
      ?? documentField(input.user.mergeMethod)
      ?? input.defaults.mergeMethod,
  }
}

/** The digest half of the two fields, or `undefined` when both sit on the compiled defaults. */
export function stageMergeDigest(resolved: ResolvedPolicyStageMerge): ResolvedPolicyStageMerge | undefined {
  return resolved.stageMode === COMPILED_STAGE_MERGE.stageMode && resolved.mergeMethod === COMPILED_STAGE_MERGE.mergeMethod
    ? undefined
    : resolved
}

export type StageMergeParse = { value: string | null } | { error: string }

/** #1642: the merge method as the form wrote it; an unknown value is refused, never coerced. */
export function parseMergeMethod(raw: string): StageMergeParse {
  const text = raw.trim()
  if (text === '') return { value: null }
  if ((MERGE_METHODS as readonly string[]).includes(text)) return { value: text }
  return { error: `mergeMethod must be one of ${MERGE_METHODS.join(', ')}; "${text}" was not saved.` }
}

/** #1642: the stage mode as the form wrote it. The empty string still means inherit. */
export function parseStageModeValue(raw: string): StageMergeParse {
  const text = raw.trim()
  if (text === '') return { value: null }
  if ((STAGE_MODES as readonly string[]).includes(text)) return { value: text }
  return { error: `stageMode must be one of ${STAGE_MODES.join(', ')}; "${text}" was not saved.` }
}

/** A document row as the surfaces pass it: the path pair, the three numbers and the two settings. */
export interface PolicyDocumentValues extends PolicyFieldValues, PolicyBudgetValues, PolicyStageMergeValues {}

export const EMPTY_POLICY_DOCUMENT: PolicyDocumentValues = {
  allowPaths: null,
  denyPaths: null,
  monthlyBudgetCny: null,
  jobBudgetCny: null,
  jobBudgetAction: null,
  stageMode: null,
  mergeMethod: null,
}

export type BudgetParse<T> = { value: T } | { error: string }

/**
 * One budget field as the settings form wrote it. `null` means the field was
 * left empty and therefore inherits; a whole number of CNY is a value; anything
 * else is refused with the field named rather than coerced, because a budget
 * that silently loses its decimals or its sign is worse than a refused save.
 */
export function parseBudgetAmount(field: string, raw: string): BudgetParse<number | null> {
  const text = raw.trim()
  if (text === '') return { value: null }
  if (!/^\d+$/.test(text)) {
    return { error: `${field} must be a whole number of CNY, 0 or more; "${text}" was not saved.` }
  }
  const value = Number(text)
  if (!Number.isSafeInteger(value)) {
    return { error: `${field} must be a whole number of CNY, 0 or more; "${text}" was not saved.` }
  }
  return { value }
}

export function parseBudgetAction(raw: string): BudgetParse<string | null> {
  const text = raw.trim()
  if (text === '') return { value: null }
  if ((BUDGET_ACTIONS as readonly string[]).includes(text)) return { value: text }
  return { error: `jobBudgetAction must be one of ${BUDGET_ACTIONS.join(', ')}; "${text}" was not saved.` }
}

/**
 * The door a deciding value came from. Ordered from the narrowest to the widest,
 * which is also the precedence `resolvePolicy` applies; `plan` sits outside the
 * order because a plan narrows the resolved pair rather than supplying it.
 */
export type PolicyLevel = 'plan' | 'repository-document' | 'repository-column' | 'user-default' | 'compiled-default'

/**
 * Which level supplied one field's value. This mirrors `resolvePolicy`'s
 * presence chain exactly — present repository value, else a present user
 * default, else the compiled default — and `test/policyDryRun.test.ts` holds the
 * two against each other, because an answer that names the wrong door sends the
 * operator to the wrong settings page. An empty string counts as absent, the
 * same rule the resolver applies.
 */
function fieldLevel(
  mode: PolicyDocumentsMode,
  repositoryLevel: PolicyLevel,
  own: string | null,
  fallback: string | null,
): PolicyLevel {
  if (mode === 'off') return repositoryLevel
  if (present(own) !== null) return repositoryLevel
  if (present(fallback) !== null) return 'user-default'
  return 'compiled-default'
}

export interface ExplainPathInput {
  mode: PolicyDocumentsMode
  path: string
  /** The repository's policy document as stored, `undefined` when it never saved one. */
  document: PolicyFieldValues | undefined
  /** The operator columns, the repository half while the switch is off or no document exists. */
  columns: PolicyFieldValues
  user: PolicyFieldValues
  defaults: PolicyFieldValues
  /** The per-plan narrowing a job carries; the dry-run door has no plan and omits it. */
  plan?: PolicyFieldValues
}

export interface PathExplanation {
  path: string
  decision: 'allowed' | 'refused'
  /** `denied` for a deny rule that matched, `not_allowed` for no allow rule that covered the path. */
  reason: 'denied' | 'not_allowed' | null
  pattern: string | null
  level: PolicyLevel
  allow: string[]
  deny: string[]
  hash: string
}

const NO_PLAN: PolicyFieldValues = { allowPaths: null, denyPaths: null }

/**
 * #1641: what a dry run answers. It reads the pair through `guardPolicy` and the
 * verdict through `checkPathGuard` — the two functions the enforcement path
 * calls — so a dry run cannot disagree with the guard, and it writes nothing.
 * The level is the only thing the guard does not already say: it names which
 * door supplied the field whose pattern decided the answer, because "this
 * repository denies it" and "your user default denies it and this repository
 * inherits" are one refusal and two different repairs.
 */
export function explainPath(input: ExplainPathInput): PathExplanation {
  const repository = repositoryPolicy(input.mode, input.document, input.columns)
  const repositoryLevel: PolicyLevel = input.mode === 'on' && input.document !== undefined
    ? 'repository-document'
    : 'repository-column'
  const plan = input.plan ?? NO_PLAN
  const pair = guardPolicy({ mode: input.mode, repository, user: input.user, defaults: input.defaults, plan })
  // The same precedence `guardPolicy` applies to a plan: a field the plan names
  // wins, including an empty one, which is why the level check is `!== null`.
  const allowLevel = plan.allowPaths === null
    ? fieldLevel(input.mode, repositoryLevel, repository.allowPaths, input.user.allowPaths)
    : 'plan'
  const denyLevel = plan.denyPaths === null
    ? fieldLevel(input.mode, repositoryLevel, repository.denyPaths, input.user.denyPaths)
    : 'plan'
  const guard = checkPathGuard([input.path], pair.allowPaths, pair.denyPaths)
  const judged = guard.files[0] ?? input.path
  const hash = effectivePolicyHash({ allow: guard.allow, deny: guard.deny })
  const violation = guard.violations[0]
  if (violation === undefined) {
    return { path: judged, decision: 'allowed', reason: null, pattern: matchingPattern(judged, guard.allow), level: allowLevel, allow: guard.allow, deny: guard.deny, hash }
  }
  const fromAllow = violation.reason === 'not_allowed'
  return {
    path: judged,
    decision: 'refused',
    reason: violation.reason,
    pattern: matchingPattern(judged, fromAllow ? guard.allow : guard.deny),
    level: fromAllow ? allowLevel : denyLevel,
    allow: guard.allow,
    deny: guard.deny,
    hash,
  }
}

export type SettingsEnumField = 'repoRole' | 'mergeMethod' | 'stageMode' | 'jobBudgetAction' | 'repoBudgetAction' | 'principalBudgetAction'

export interface SettingsEnumInput {
  repoRole?: string
  mergeMethod?: string
  stageMode?: string
  jobBudgetAction?: string
  repoBudgetAction?: string
  principalBudgetAction?: string
}

export interface ParsedSettingsEnums {
  /** `null` when the form left the role empty: keep the current role. */
  repoRole: RepoRole | null
  mergeMethod: (typeof MERGE_METHODS)[number]
  stageMode: StageMode
  jobBudgetAction: BudgetAction
  repoBudgetAction: BudgetAction
  principalBudgetAction: BudgetAction
}

export type SettingsEnumsParse =
  | { ok: true; value: ParsedSettingsEnums }
  | { ok: false; field: SettingsEnumField }

function pickSettingsEnum<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined | null {
  if (value === undefined || value === '') return undefined
  return (allowed as readonly string[]).includes(value) ? (value as T) : null
}

// #2007: the settings save refuses a non-empty enum value outside its closed
// set instead of coercing it into a default; missing or empty keeps the old
// default (or the current role), so a legacy form still saves.
export function parseSettingsEnums(raw: SettingsEnumInput): SettingsEnumsParse {
  let repoRole: RepoRole | null = null
  if (raw.repoRole !== undefined && raw.repoRole !== '') {
    repoRole = parseRepoRole(raw.repoRole)
    if (repoRole === null) return { ok: false, field: 'repoRole' }
  }
  const mergeMethod = pickSettingsEnum(raw.mergeMethod, MERGE_METHODS)
  if (mergeMethod === null) return { ok: false, field: 'mergeMethod' }
  const stageMode = pickSettingsEnum(raw.stageMode, STAGE_MODES)
  if (stageMode === null) return { ok: false, field: 'stageMode' }
  const jobBudgetAction = pickSettingsEnum(raw.jobBudgetAction, BUDGET_ACTIONS)
  if (jobBudgetAction === null) return { ok: false, field: 'jobBudgetAction' }
  const repoBudgetAction = pickSettingsEnum(raw.repoBudgetAction, BUDGET_ACTIONS)
  if (repoBudgetAction === null) return { ok: false, field: 'repoBudgetAction' }
  const principalBudgetAction = pickSettingsEnum(raw.principalBudgetAction, BUDGET_ACTIONS)
  if (principalBudgetAction === null) return { ok: false, field: 'principalBudgetAction' }
  return {
    ok: true,
    value: {
      repoRole,
      mergeMethod: mergeMethod ?? 'squash',
      stageMode: stageMode ?? 'off',
      jobBudgetAction: jobBudgetAction ?? 'alert',
      repoBudgetAction: repoBudgetAction ?? 'alert',
      principalBudgetAction: principalBudgetAction ?? 'alert',
    },
  }
}
