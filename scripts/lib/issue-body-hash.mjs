// The one definition of an issue body's hash, shared by the gate that reads a
// verdict and the tool a verdict writer records with (#324).
//
// A verdict names a 12-hex sha256 of the issue body. Two forms exist on the
// board: the raw body (whitespace included) and the body with trailing
// whitespace stripped, which is what several published verdicts were written
// over. Before this module the gate compared the raw form only, so a CHANGES
// verdict written over the trimmed form read as `no-pass` — the card looked
// unblocked while a live refusal was standing.
//
// The tolerance is exactly trailing whitespace and nothing else: no leading
// whitespace, no CRLF conversion, no Unicode normalisation. Any other byte
// difference stays a material edit, which is why `stale-pass` still exists.

import { createHash } from 'node:crypto'

// sha256 over the whole decoded body, first 12 hex — the published convention.
export function hashBody(body) {
  return createHash('sha256').update(Buffer.from(String(body ?? ''), 'utf8')).digest('hex').slice(0, 12)
}

// `rstrip`: trailing whitespace, which is the form the verdicts now on the board
// were written over. It deliberately leaves every other byte alone — a leading
// space, a CRLF conversion or a re-wrap is still a material edit.
export function rstripBody(body) {
  return String(body ?? '').replace(/\s+$/u, '')
}

export function bodyHashes(body) {
  const raw = hashBody(body)
  const trimmed = hashBody(rstripBody(body))
  return { raw, trimmed, differ: raw !== trimmed }
}

// Which form a verdict's hash names, if either. `raw` wins when the two forms
// are equal, so a body with no trailing whitespace never prints a suffix.
//
// #1809: the published spelling is 12 hex, but the team's verdict writer emits
// 16, and 16 is a strict extension of 12 — the first 12 characters are the same
// digest. A longer spelling therefore names the same claim, and is compared by
// its first 12; the matched form is returned, so every machine line keeps
// printing the 12-digit one.
const DIGEST = /^[0-9a-f]{12,64}$/

export function matchBodyHash(body, hash) {
  return matchBodyForms(bodyHashes(body), hash)
}

// The same comparison over hashes already computed, so a caller that read the
// body once does not hash it again per verdict comment.
export function matchBodyForms(forms, hash) {
  const named = String(hash ?? '')
  if (!DIGEST.test(named)) return null
  const prefix = named.slice(0, 12)
  if (prefix === forms.raw) return { form: 'raw', hash: forms.raw }
  if (prefix === forms.trimmed) return { form: 'trimmed', hash: forms.trimmed }
  return null
}

// Printed next to a hash, only when the trimmed form is the one that matched.
export function trimmedSuffix(form) {
  return form === 'trimmed' ? ' (trimmed)' : ''
}
