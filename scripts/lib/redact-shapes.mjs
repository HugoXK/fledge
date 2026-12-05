// One recogniser for every secret shape Fledge can meet in a job log, a callback
// or a URL, shared by the app (`src/lib/redact.ts`) and the FlyBot bridge, which
// is a separate process with no build step (#1525).
//
// The bridge used to carry its own four-pattern copy. The copies had already
// drifted — `flg_`, `gho_`, JWTs and `password=` survived in the bridge — so the
// fix is one implementation rather than a matching list in two places.

// A literal has no shape a pattern can recognise; it is matched by value. Short
// values are ordinary words in prose, so replacing them would shred a summary
// without protecting anything. The floor lives here, not only at the callers,
// because the bridge registers tokens that default to an empty string.
export const LITERAL_MIN_LENGTH = 8

// A PEM block is bounded by its own markers, so walk from each begin marker to
// the next end marker instead of letting one regex span arbitrary log text.
// Both header patterns cap the label at 32 characters; an unbounded `[A-Z ]*`
// before a literal that shares that class backtracked once per marker (CodeQL
// js/polynomial-redos). An unmatched begin redacts the rest: a partial block is
// still key material.
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z ]{0,32}PRIVATE KEY-----/g
const PRIVATE_KEY_END = /-----END [A-Z ]{0,32}PRIVATE KEY-----/g

function redactPrivateKeys(text) {
  let output = ''
  let cursor = 0
  PRIVATE_KEY_BEGIN.lastIndex = 0
  for (let begin = PRIVATE_KEY_BEGIN.exec(text); begin !== null; begin = PRIVATE_KEY_BEGIN.exec(text)) {
    PRIVATE_KEY_END.lastIndex = begin.index + begin[0].length
    const end = PRIVATE_KEY_END.exec(text)
    const stop = end === null ? text.length : end.index + end[0].length
    output += `${text.slice(cursor, begin.index)}[redacted-private-key]`
    cursor = stop
    PRIVATE_KEY_BEGIN.lastIndex = stop
  }
  return output + text.slice(cursor)
}

// Shape rules run in this order because an earlier placeholder keeps a later
// rule from matching inside what it replaced.
const SHAPE_RULES = [
  // No leading boundary on an opaque prefix: a summary can glue a token onto a
  // word ("…xyzghp_…") and a fragment of a token is still a token. `sk-` keeps
  // its boundary because English words contain "sk-" ("ri sk-assessment…").
  [/(gh[pousr]_[A-Za-z0-9_]{20,})\b/g, '[redacted-github-token]'],
  [/github_pat_[A-Za-z0-9_]{20,}\b/g, '[redacted-github-token]'],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, '[redacted-jwt]'],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[redacted-api-key]'],
  [/flg_[A-Za-z0-9_-]{16,}\b/g, '[redacted-fledge-token]'],
  [/\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, '[redacted-aws-key]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[redacted-google-key]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, '$1[redacted]'],
  // Credentials in a URL (`scheme://user:password@host`) have no key name to
  // match, and the token may also be the username, which the token patterns
  // above already replace. The username group may be empty: `redis://:pass@host`
  // is the ordinary DSN when the user comes from the environment, and the
  // password is the secret even when no user is named (#1606).
  [/([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]*):([^/\s@]+)@/gi, '$1[redacted-credentials]@'],
  // A bare `Authorization:` line with no value after it must stay untouched;
  // this rule requires the literal `token` and at least one value character, so
  // prose that only mentions the header is not redacted (#1606).
  [/(\bAuthorization\s*:\s*token\s+)([^"'&\s<>]+)/gi, '$1[redacted]'],
  // `token=`, `password=` and their siblings, including a quoted value and an
  // `Authorization: token …`-shaped key/value pair.
  [
    /(\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|account[_-]?key)\b\s*[=:]\s*)(["']?)([^"'&\s<>]+)\2/gi,
    '$1$2[redacted]$2',
  ],
]

/** The literal values worth replacing, longest first so a shorter one cannot cut a longer one. */
export function usableLiterals(values) {
  const unique = new Set()
  for (const value of values) {
    if (typeof value === 'string' && value.length >= LITERAL_MIN_LENGTH) unique.add(value)
  }
  return [...unique].sort((a, b) => b.length - a.length)
}

/**
 * Redact every shape and every registered literal in `value`.
 *
 * Run this before a slice: a secret cut in half is a fragment no pattern can
 * recognise, and redacting after the cut would leave it.
 */
export function redactText(value, literals = []) {
  let text = String(value ?? '')
  for (const secret of usableLiterals(literals)) {
    if (text.includes(secret)) text = text.split(secret).join('[redacted-secret]')
  }
  text = redactPrivateKeys(text)
  for (const [pattern, replacement] of SHAPE_RULES) text = text.replace(pattern, replacement)
  return text
}
