// Canonical JSON: key order is the file's, not the caller's.
//
// A receipt is signed by the owner over its bytes, so two runs over the same
// tree must produce the same bytes. `JSON.stringify` keeps insertion order,
// which would make the payload depend on the order code happened to assign its
// fields; sorting every object key at every depth removes that freedom.
import { createHash } from 'node:crypto'

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key])
    return out
  }
  return value
}

export function canonicalJson(value) {
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`
}

export function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex')
}
