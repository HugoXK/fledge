// #1391: guardrail policy documents. A repository row keeps carrying its own
// values; this module adds the user default and the resolver that decides which
// value wins, **field by field** rather than document by document — a repository
// that overrides only `deny_paths` still inherits the user's `allow_paths`.
//
// The slice ships dark: with `POLICY_DOCUMENTS=off` the resolver returns exactly
// the repository values the guard reads today, so the feature can land without a
// call-site change and without an observable difference.

import { sha256Hex } from './secrets.js'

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

/**
 * The effective policy's identity: `sha256('policy-v1:' + JSON.stringify({allow,
 * deny}))`, lowercase hex, 64 characters. The arrays are the patterns in the
 * order the resolver returned them — stored order, never sorted. Two operators
 * who wrote the same patterns in a different order wrote two documents, and the
 * digest has to say which one a job ran under.
 */
export function effectivePolicyHash(pair: { allow: string[]; deny: string[] }): string {
  return sha256Hex(`${POLICY_HASH_PREFIX}${JSON.stringify({ allow: pair.allow, deny: pair.deny })}`)
}
