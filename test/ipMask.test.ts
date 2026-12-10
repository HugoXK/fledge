import test from 'node:test'
import assert from 'node:assert/strict'
import { maskIp } from '../src/lib/redact.js'

// #694: the session list and the log sink show a masked address, never a whole
// one. A connection that arrives over IPv4 on a dual-stack listener is reported
// by Node as an IPv4-mapped IPv6 address (`::ffff:203.0.113.42`), which the
// reader must still treat as an IPv4 tail: the dotted quad is an address, not an
// IPv6 group.

test('an IPv4-mapped IPv6 address keeps the mapping and drops the last octet', () => {
  assert.equal(maskIp('::ffff:203.0.113.42'), '::ffff:203.0.113.0')
  assert.equal(maskIp('::ffff:10.1.2.3'), '::ffff:10.1.2.0')
})

test('a plain IPv4 address still drops its last octet', () => {
  assert.equal(maskIp('203.0.113.42'), '203.0.113.0')
})

test('a full IPv6 address still keeps only its first two groups', () => {
  assert.equal(maskIp('2001:db8:1234:5678:9abc:def0:1111:2222'), '2001:db8::')
})

test('an absent address still renders as a dash', () => {
  assert.equal(maskIp(null), '—')
  assert.equal(maskIp(''), '—')
})
