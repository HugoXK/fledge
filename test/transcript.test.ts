import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { parseChiefTranscript, redactChiefText } from '../src/lib/chiefTranscript.js'
import { readZipText } from '../src/lib/zip.js'

function makeZip(name: string, text: string, compress = false): Buffer {
  const filename = Buffer.from(name)
  const plain = Buffer.from(text)
  const data = compress ? deflateRawSync(plain) : plain
  const method = compress ? 8 : 0
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(method, 8)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(plain.length, 22)
  local.writeUInt16LE(filename.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(method, 10)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(plain.length, 24)
  central.writeUInt16LE(filename.length, 28)
  central.writeUInt32LE(0, 42)
  const cdOffset = local.length + filename.length + data.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.length + filename.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  return Buffer.concat([local, filename, data, central, filename, eocd])
}

test('zip reader extracts the session jsonl entry', () => {
  const text = '{"type":"session"}\n{"type":"user/message"}\n'
  assert.equal(readZipText(makeZip('session.v4.jsonl', text), /^session(?:\.v\d+)?\.jsonl$/), text)
  assert.equal(readZipText(makeZip('session.v4.jsonl', text, true), /^session(?:\.v\d+)?\.jsonl$/), text)
  assert.equal(readZipText(makeZip('other.txt', text), /^session(?:\.v\d+)?\.jsonl$/), null)
})

test('chief transcript keeps human turns and redacts internal job prompts', () => {
  const events = [
    { type: 'session', id: 's1' },
    { type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fledge provisioning request. Do not write code.' }] } },
    { type: 'user/message', time: 2, data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled' }] } },
    { type: 'user/message', time: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[Fledge owner message]\nPlease report progress.' }] } },
    { type: 'assistant/message', time: 4, data: { message: { content: [{ type: 'text', text: 'One test is still red.' }, { type: 'tool-call', name: 'bash' }] } } },
    { type: 'assistant/message', time: 5, data: { message: { content: [{ type: 'text', text: 'Bearer flg_secretsecret and more.' }] } } },
    { type: 'user/message', time: 6, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'A Fledge job is ready. Work in your own workspace.' }] } },
    { type: 'assistant/message', time: 7, data: { message: { content: [{ type: 'text', text: 'Internal job reply.' }] } } },
    { type: 'user/message', time: 8, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'What is left?' }] } },
    { type: 'assistant/message', time: 9, data: { message: { content: [{ type: 'text', text: 'Two tests, then a PR.' }] } } },
  ]
  const messages = parseChiefTranscript(events.map((event) => JSON.stringify(event)).join('\n'))
  assert.deepEqual(messages.map((message) => message.role), ['user', 'chief', 'user', 'chief'])
  assert.equal(messages[0]?.text, 'Please report progress.')
  assert.match(messages[1]?.text ?? '', /One test is still red/)
  assert.match(messages[1]?.text ?? '', /\[redacted/)
  assert.equal(messages[2]?.text, 'What is left?')
  assert.equal(messages[3]?.text, 'Two tests, then a PR.')
  assert.equal(messages.some((message) => message.text.includes('Internal job reply')), false)
  assert.equal(redactChiefText('ghp_123456789012345678901234567890'), '[redacted-github-token]')
})

test('chief transcript skips a JSON null line instead of crashing', () => {
  const user = JSON.stringify({ type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please report progress.' }] } })
  const reply = JSON.stringify({ type: 'assistant/message', time: 2, data: { message: { content: [{ type: 'text', text: 'Two tests, then a PR.' }] } } })
  const baseline = parseChiefTranscript([user, reply].join('\n'))
  assert.deepEqual(baseline.map((message) => message.role), ['user', 'chief'])
  assert.deepEqual(parseChiefTranscript(['null', user, 'null', reply, 'null'].join('\n')), baseline)
  assert.deepEqual(parseChiefTranscript([user, 'null', reply].join('\n')), baseline)
  assert.deepEqual(parseChiefTranscript('null'), [])
  assert.deepEqual(parseChiefTranscript(['null', 'null'].join('\n')), [])
})

test('chief transcript skips non-object JSON lines and keeps valid events', () => {
  const user = JSON.stringify({ type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[Fledge owner message]\nWhat is left?' }] } })
  const reply = JSON.stringify({ type: 'assistant/message', time: 2, data: { message: { content: [{ type: 'text', text: 'Two tests, then a PR.' }] } } })
  const baseline = parseChiefTranscript([user, reply].join('\n'))
  for (const line of ['"text"', '42', 'true', '[]', 'null']) {
    assert.deepEqual(parseChiefTranscript([user, line, reply].join('\n')), baseline, `line ${line} is skipped`)
  }
})

function makeMultiZip(entries: { name: string; text: string; compress?: boolean }[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let localOffset = 0
  for (const entry of entries) {
    const filename = Buffer.from(entry.name)
    const plain = Buffer.from(entry.text)
    const data = entry.compress ? deflateRawSync(plain) : plain
    const method = entry.compress ? 8 : 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(plain.length, 22)
    local.writeUInt16LE(filename.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(plain.length, 24)
    central.writeUInt16LE(filename.length, 28)
    central.writeUInt32LE(localOffset, 42)
    localParts.push(local, filename, data)
    centralParts.push(central, filename)
    localOffset += local.length + filename.length + data.length
  }
  const centralDirectory = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12)
  eocd.writeUInt32LE(localOffset, 16)
  return Buffer.concat([...localParts, centralDirectory, eocd])
}

test('zip reader returns null for corrupt deflate data', () => {
  const zip = makeZip('session.jsonl', 'hello', true)
  const dataStart = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28)
  zip.writeUInt8(zip.readUInt8(dataStart) ^ 0xff, dataStart)
  assert.doesNotThrow(() => readZipText(zip, /^session\.jsonl$/))
  assert.equal(readZipText(zip, /^session\.jsonl$/), null)
})

test('zip reader returns null when a stored size claims central-directory bytes', () => {
  const text = 'hello'
  const zip = makeZip('session.jsonl', text)
  const dataStart = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28)
  const eocd = zip.length - 22
  const cdOffset = zip.readUInt32LE(eocd + 16)
  assert.equal(cdOffset - dataStart, text.length)
  zip.writeUInt32LE(text.length + 16, cdOffset + 20)
  assert.ok(dataStart + text.length + 16 < zip.length)
  assert.equal(readZipText(zip, /^session\.jsonl$/), null)
})

test('zip reader returns null when a stored size runs past the buffer', () => {
  const text = 'hello'
  const zip = makeZip('session.jsonl', text)
  const dataStart = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28)
  const eocd = zip.length - 22
  const cdOffset = zip.readUInt32LE(eocd + 16)
  assert.equal(cdOffset - dataStart, text.length)
  zip.writeUInt32LE(text.length + 1_000, cdOffset + 20)
  assert.ok(dataStart + text.length + 1_000 > zip.length)
  assert.equal(readZipText(zip, /^session\.jsonl$/), null)
})

test('zip reader returns null when a stored size claims the next entry', () => {
  const zip = makeMultiZip([
    { name: 'session.jsonl', text: 'hello' },
    { name: 'other.txt', text: 'world' },
  ])
  const eocd = zip.length - 22
  const cdOffset = zip.readUInt32LE(eocd + 16)
  zip.writeUInt32LE(Buffer.byteLength('hello') + 3, cdOffset + 20)
  assert.equal(readZipText(zip, /^session\.jsonl$/), null)
})

test('zip reader accepts entries that end exactly at the next boundary', () => {
  const zip = makeMultiZip([
    { name: 'session.jsonl', text: 'hello' },
    { name: 'other.txt', text: 'world', compress: true },
  ])
  assert.equal(readZipText(zip, /^session\.jsonl$/), 'hello')
  assert.equal(readZipText(zip, /^other\.txt$/), 'world')
})
