import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { VETO_LABELS } from '../scripts/lib/merge-clean.mjs'

// #1462: after `security-block` joined the drain's veto set (#1460), two files
// still described three labels. The source of truth is `VETO_LABELS`; these two
// reads pin the prose to it, so a fourth veto cannot land without the file every
// agent reads first naming it.

function agentStep8(): string {
  const text = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8')
  const match = /8\. \*\*Merge\.\*\*([\s\S]*?)\n9\. \*\*Release\.\*\*/.exec(text)
  return match?.[1] ?? ''
}

function workflowHeader(): string {
  const lines = readFileSync(new URL('../.github/workflows/merge-clean.yml', import.meta.url), 'utf8').split('\n')
  const header: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    // The file opens with `name:`, then the comment block, then `on:`.
    if (trimmed.startsWith('on:')) break
    if (trimmed.startsWith('#')) header.push(line)
  }
  return header.join('\n')
}

test('AGENTS.md step 8 names every label the clean drain vetoes', () => {
  const step = agentStep8()
  assert.notEqual(step, '', 'AGENTS.md step 8 must be readable; the merge rule is the one every agent reads')
  for (const label of VETO_LABELS) {
    assert.match(step, new RegExp(`\`${label}\``), `step 8 must name the \`${label}\` veto, not only the older three`)
  }
})

test('the merge-clean workflow header names the four labels its own code reads', () => {
  const header = workflowHeader()
  assert.notEqual(header, '', 'the merge-clean workflow must keep a header comment that explains the veto set')
  for (const label of VETO_LABELS) {
    assert.match(header, new RegExp(`\`${label}\``), `the header must name the \`${label}\` veto`)
  }
})
