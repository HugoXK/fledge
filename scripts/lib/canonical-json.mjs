// Canonical JSON: key order is the file's, not the caller's.
//
// A receipt is signed by the owner over its bytes, so two runs over the same
// tree must produce the same bytes. `JSON.stringify` keeps insertion order,
// which would make the payload depend on the order code happened to assign its
// fields; sorting every object key at every depth removes that freedom.
//
// The walk is also the input check. A receipt signs whatever this emits, so a
// value JSON cannot carry is refused instead of guessed at (#1545): a dropped
// `undefined` key changes the payload's field set, and a `NaN` coerced to
// `null` gives two different receipts one signature.
import { createHash } from 'node:crypto'

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const ARRAY_INDEX = /^(0|[1-9][0-9]*)$/

function refuse(path, reason) {
  throw new TypeError(`canonicalJson: ${path} ${reason}`)
}

function at(path, key) {
  return IDENTIFIER.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`
}

function prototypeName(proto) {
  const name = proto?.constructor?.name
  return typeof name === 'string' && name !== '' ? name : 'an anonymous prototype'
}

function numberAt(value, path) {
  if (Number.isNaN(value)) refuse(path, 'is NaN, which JSON cannot represent')
  if (!Number.isFinite(value)) refuse(path, `is ${value}, which JSON cannot represent`)
  if (Object.is(value, -0)) refuse(path, 'is -0, which JSON.stringify writes as 0')
  return value
}

function arrayAt(value, path) {
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key === 'length') continue
    if (!ARRAY_INDEX.test(key) || Number(key) >= value.length) {
      refuse(path, `has an own property ${JSON.stringify(key)} that is not an index, which JSON.stringify drops`)
    }
  }
  const out = []
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      refuse(path, `is a sparse array; JSON.stringify writes null for the hole at ${path}[${index}]`)
    }
    out.push(sortKeys(value[index], `${path}[${index}]`))
  }
  return out
}

function objectAt(value, path) {
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    refuse(path, `is not a plain JSON object (${prototypeName(proto)}), so its contents are not the fields a reader sees`)
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    refuse(path, 'has a symbol-keyed property, which JSON.stringify drops')
  }
  const names = Object.getOwnPropertyNames(value)
  const keys = Object.keys(value).sort()
  if (names.length !== keys.length) {
    const hidden = names.find((key) => !Object.prototype.propertyIsEnumerable.call(value, key))
    refuse(path, `has a non-enumerable own property ${JSON.stringify(hidden)}, which JSON.stringify drops`)
  }
  // A null-prototype sink keeps an own `__proto__` field an own field instead of
  // setting this object's prototype.
  const out = Object.create(null)
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor?.get || descriptor?.set) {
      refuse(path, `has an accessor property ${JSON.stringify(key)}, whose bytes would depend on when they were read`)
    }
    out[key] = sortKeys(value[key], at(path, key))
  }
  return out
}

function sortKeys(value, path) {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return numberAt(value, path)
  if (typeof value === 'bigint') refuse(path, 'is a BigInt, which JSON cannot represent')
  if (typeof value === 'undefined') refuse(path, 'is undefined, which JSON.stringify drops')
  if (typeof value === 'function' || typeof value === 'symbol') {
    refuse(path, `is a ${typeof value}, which JSON.stringify drops`)
  }
  return Array.isArray(value) ? arrayAt(value, path) : objectAt(value, path)
}

export function canonicalJson(value) {
  return `${JSON.stringify(sortKeys(value, '$'), null, 2)}\n`
}

export function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex')
}
