// #1391: guardrail policy documents. A repository row keeps carrying its own
// values; this module adds the user default and the resolver that decides which
// value wins, **field by field** rather than document by document — a repository
// that overrides only `deny_paths` still inherits the user's `allow_paths`.
//
// The slice ships dark: with `POLICY_DOCUMENTS=off` the resolver returns exactly
// the repository values the guard reads today, so the feature can land without a
// call-site change and without an observable difference.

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
