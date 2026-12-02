import test from 'node:test'
import assert from 'node:assert/strict'
import { escapeCommandData, warningLine } from '../scripts/lib/annotation.mjs'

// #1489 Rev 2 AC3: the refusal a `blocked` PASS records is printed as one GitHub
// workflow command, and the message carries an API reason. GitHub reads `::name::`
// out of the log, so `%`, CR and LF inside the message have to be escaped or a
// reason with a response body in it could close the command and open another. The
// order matters: `%` goes first, so an `%0A` in the input is not read as the
// escape sequence it spells.

test('#1489: escapeCommandData escapes the percent sign first', () => {
  // If `%` were escaped last, the `%0A` this input spells would survive as the
  // newline escape and GitHub would read a second log line out of one message.
  assert.equal(escapeCommandData('100% green'), '100%25 green')
  assert.equal(escapeCommandData('%0A'), '%250A')
})

test('#1489: escapeCommandData turns CR and LF into their command escapes', () => {
  assert.equal(escapeCommandData('one\ntwo'), 'one%0Atwo')
  assert.equal(escapeCommandData('one\r\ntwo'), 'one%0D%0Atwo')
  assert.equal(escapeCommandData('one\r two'), 'one%0D two')
})

test('#1489: warningLine is one line and keeps the message after the prefix', () => {
  const line = warningLine('gate-repair: abc cannot be repainted — a\nred stands')
  assert.equal(line, '::warning::gate-repair: abc cannot be repainted — a%0Ared stands')
  assert.equal(line.split('\n').length, 1, 'a reason can never open a second log line')
  assert.ok(line.startsWith('::warning::'), 'the annotation name is the one the job log reads')
})
