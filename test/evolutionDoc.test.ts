import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// #429: the proposal page is the contract an adapter must satisfy before it
// exists. This test is a guard against the page drifting into a design that
// assumes cross-repository execution, and against the link quietly disappearing.

const page = readFileSync(new URL('../docs/evolution.md', import.meta.url), 'utf8')
const flat = page.replace(/\s+/g, ' ')
const architecture = readFileSync(new URL('../docs/architecture.md', import.meta.url), 'utf8')
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')

test('#429 the evolution page states the four sections the adapter contract needs', () => {
  const sections = [
    '## Dataset ownership',
    '## What may leave a repository',
    '## No cross-repository execution in v1',
    '## Resume and at-least-once semantics',
  ]
  for (const heading of sections) assert.ok(page.includes(heading), `${heading} must exist`)
  assert.ok(flat.includes('no cross-repository execution in v1'), 'the v1 decision is one searchable sentence')
})

test('#429 the evolution page is reachable from the architecture and the README list', () => {
  assert.match(architecture, /\[evolution\.md\]\(evolution\.md\)/, 'docs/architecture.md links the page')
  assert.match(readme, /\[docs\/evolution\.md\]\(docs\/evolution\.md\)/, 'the README documentation list links the page')
})

test('#429 the page names the failure modes and the question the owner must answer', () => {
  assert.ok(flat.includes('missing adapter'), 'the missing-adapter failure is named')
  assert.ok(flat.includes('fails closed'), 'a missing adapter fails closed')
  assert.match(page, /## The open question for the owner/)
})
