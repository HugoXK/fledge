import test from 'node:test'
import assert from 'node:assert/strict'
import { canonicalJson } from '../scripts/lib/canonical-json.mjs'

// The canonicaliser is what the promotion receipt signs (#1536). Its two
// properties are: one payload gives one byte string, and two different payloads
// never share one. JSON cannot carry `undefined`, `NaN`, `BigInt`, a Date or a
// class instance, so a value it cannot round-trip is refused here instead of
// being dropped or coerced into some other field's bytes (#1545).

class Point {
  x = 1
}

function refusal(run: () => unknown, pattern: RegExp) {
  try {
    run()
  } catch (error) {
    assert.ok(error instanceof TypeError, `expected a TypeError, got ${String(error)}`)
    assert.match((error as Error).message, pattern)
    return
  }
  assert.fail(`expected a refusal matching ${pattern}, but a value came back`)
}

test('refuses a Date instead of serialising it as an empty object', () => {
  refusal(() => canonicalJson({ at: new Date(0), n: 1 }), /\$\.at is not a plain JSON object \(Date\)/)
})

test('refuses a class instance instead of serialising its own fields', () => {
  refusal(() => canonicalJson({ point: new Point() }), /not a plain JSON object \(Point\)/)
})

test('refuses an undefined value instead of dropping the key', () => {
  refusal(() => canonicalJson({ at: undefined, n: 1 }), /\$\.at is undefined/)
})

test('refuses an undefined element instead of writing null', () => {
  refusal(() => canonicalJson([1, undefined, 3]), /\$\[1\] is undefined/)
})

test('refuses NaN, which would make {n: NaN} and {n: null} the same bytes', () => {
  refusal(() => canonicalJson({ n: Number.NaN }), /\$\.n is NaN/)
  assert.equal(canonicalJson({ n: null }), '{\n  "n": null\n}\n')
})

test('refuses both infinities', () => {
  refusal(() => canonicalJson({ n: Infinity }), /\$\.n is Infinity/)
  refusal(() => canonicalJson({ n: -Infinity }), /\$\.n is -Infinity/)
})

test('refuses -0, which JSON.stringify would write as 0', () => {
  refusal(() => canonicalJson({ n: -0 }), /\$\.n is -0/)
  assert.equal(canonicalJson({ n: 0 }), '{\n  "n": 0\n}\n')
})

test('refuses a BigInt', () => {
  refusal(() => canonicalJson({ n: 1n }), /\$\.n is a BigInt/)
})

test('refuses a Map or a Set', () => {
  refusal(() => canonicalJson({ m: new Map([['a', 1]]) }), /not a plain JSON object \(Map\)/)
  refusal(() => canonicalJson({ s: new Set([1]) }), /not a plain JSON object \(Set\)/)
})

test('refuses a function or symbol value, and a symbol-keyed field', () => {
  refusal(() => canonicalJson({ f: () => 1 }), /\$\.f is a function/)
  refusal(() => canonicalJson({ s: Symbol('s') }), /\$\.s is a symbol/)
  refusal(() => canonicalJson({ [Symbol('k')]: 1 }), /symbol-keyed property/)
})

test('refuses an own toJSON method rather than letting it rewrite the payload', () => {
  refusal(() => canonicalJson({ toJSON: () => 'x' }), /\$\.toJSON is a function/)
})

test('refuses a sparse array instead of writing null for the hole', () => {
  const sparse: Array<number> = [1, 2, 3]
  sparse.length = 5
  refusal(() => canonicalJson(sparse), /\$ is a sparse array.*\$\[3\]/)
})

test('refuses an own property on an array that is not an index', () => {
  const extra: Array<number> & { note?: string } = [1, 2]
  extra.note = 'x'
  refusal(() => canonicalJson(extra), /own property "note" that is not an index/)
})

test('refuses a non-enumerable field instead of dropping it', () => {
  const hidden: { n: number; at?: Date } = { n: 1 }
  Object.defineProperty(hidden, 'at', { value: new Date(0), enumerable: false })
  refusal(() => canonicalJson(hidden), /non-enumerable own property "at"/)
})

test('refuses an accessor field, whose bytes would depend on when they were read', () => {
  const live = {
    n: 1,
    get at() {
      return Date.now()
    },
  }
  refusal(() => canonicalJson(live), /accessor property "at"/)
})

test('names the path of the offending value', () => {
  refusal(() => canonicalJson({ outer: [{ inner: Number.NaN }] }), /\$\.outer\[0\]\.inner is NaN/)
})

test('refuses an undefined payload at the root', () => {
  refusal(() => canonicalJson(undefined), /\$ is undefined/)
})

test('keeps an own __proto__ field an own field instead of a prototype', () => {
  const parsed: unknown = JSON.parse('{"__proto__":{"polluted":1},"a":2}')
  assert.equal(canonicalJson(parsed), '{\n  "__proto__": {\n    "polluted": 1\n  },\n  "a": 2\n}\n')
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
})

test('keeps the encoder byte-identical for the payload a receipt is made of', () => {
  const receipt = {
    format: 'fledge-receipt',
    version: 1,
    tag: 'v0.6.1',
    commit: '8a5d43d178ce11187db2795d90666b9c9d7a2b2f',
    artifacts: [
      { path: 'dist/main.js', sha256: 'a'.repeat(64), bytes: 12 },
      { path: 'dist/sub/lib.js', sha256: 'b'.repeat(64), bytes: 8 },
    ],
    rules: { path: 'scripts/risk-rules.json', sha256: 'c'.repeat(64) },
    evidence: null,
  }
  const expected = `{
  "artifacts": [
    {
      "bytes": 12,
      "path": "dist/main.js",
      "sha256": "${'a'.repeat(64)}"
    },
    {
      "bytes": 8,
      "path": "dist/sub/lib.js",
      "sha256": "${'b'.repeat(64)}"
    }
  ],
  "commit": "8a5d43d178ce11187db2795d90666b9c9d7a2b2f",
  "evidence": null,
  "format": "fledge-receipt",
  "rules": {
    "path": "scripts/risk-rules.json",
    "sha256": "${'c'.repeat(64)}"
  },
  "tag": "v0.6.1",
  "version": 1
}
`
  assert.equal(canonicalJson(receipt), expected)
  assert.equal(canonicalJson(receipt), canonicalJson({ ...receipt, artifacts: [...receipt.artifacts] }))
})

test('accepts every value JSON can carry, including a null-prototype record', () => {
  const record: Record<string, unknown> = Object.create(null)
  record.b = 2
  record.a = 1
  assert.equal(canonicalJson(record), '{\n  "a": 1,\n  "b": 2\n}\n')
  assert.equal(canonicalJson('ü'), '"ü"\n')
  assert.equal(canonicalJson(null), 'null\n')
  assert.equal(canonicalJson(true), 'true\n')
  assert.equal(canonicalJson([]), '[]\n')
  assert.equal(canonicalJson({}), '{}\n')
})
