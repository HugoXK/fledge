import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

// #654: the product thesis is a gate, not a mood. The issue list is admitted
// through the five questions on this page, so the page, its one loop and the one
// link from `AGENTS.md` have to be pinned where a rewrite cannot quietly drop
// them. The suite reads the files themselves, the way `test/gateDocs.test.ts` does,
// and flattens the prose so a re-wrap is not a failure while a changed sentence is.

const docUrl = new URL('../docs/product.md', import.meta.url)
const agentsUrl = new URL('../AGENTS.md', import.meta.url)
const LINK = '[docs/product.md](docs/product.md)'

const ONE_LOOP = 'connect a repository -> state a goal -> Fledge opens one focused PR -> the person reviews the diff, tests, CI and cost -> merge -> repeat'

// The five questions triage applies. Each is pinned whole: renumbering, merging
// two questions or softening one is a product decision, and it has to show up as
// a red test rather than as a new priority nobody argued for.
const QUESTIONS = [
  'Does it reduce time-to-first-good-PR or time-to-merge for a real maintainer?',
  'Does it increase trust in a decision (proof, provenance, honest failure, cost, scope)?',
  'Does it reduce the number of concepts or clicks needed for the one loop?',
  'Does it make a returning maintainer more likely to open Fledge this week?',
  'Does it remove a class of human rescue (a stuck job, a bad plan, an unclear failure)?',
]

function flat(url: URL): string {
  return readFileSync(url, 'utf8').replace(/\s+/g, ' ')
}

test('#654: docs/product.md exists and states the one loop verbatim', () => {
  assert.ok(existsSync(docUrl), 'docs/product.md must exist: it is the product thesis a feature is admitted against')
  assert.ok(flat(docUrl).includes(ONE_LOOP), `docs/product.md must keep the one loop verbatim: ${ONE_LOOP}`)
})

test('#654: the admission test has exactly five questions, numbered 1 to 5', () => {
  const raw = readFileSync(docUrl, 'utf8')
  const start = raw.indexOf('## Feature admission test')
  const end = raw.indexOf('## Success measures')
  assert.ok(start !== -1 && end > start, 'docs/product.md must keep the Feature admission test section before Success measures')
  const section = raw.slice(start, end)
  const numbered = [...section.matchAll(/^([1-9])\. (.+)$/gm)]
  assert.equal(numbered.length, 5, 'the admission test admits a feature only through five numbered questions')
  assert.deepEqual(numbered.map((match) => match[1]), ['1', '2', '3', '4', '5'], 'the questions are numbered 1 to 5, so a card can cite one by number')
  const text = section.replace(/\s+/g, ' ')
  for (const [index, question] of QUESTIONS.entries()) {
    assert.ok(text.includes(question), `docs/product.md must keep admission question ${index + 1}: ${question}`)
  }
})

test('#654: AGENTS.md links docs/product.md once, from "What Fledge is", and the link resolves', () => {
  const text = readFileSync(agentsUrl, 'utf8')
  assert.equal(text.split(LINK).length - 1, 1, `AGENTS.md must carry exactly one ${LINK} link`)
  const start = text.indexOf('## What Fledge is')
  assert.ok(start !== -1, 'AGENTS.md must keep the What Fledge is section')
  const next = text.indexOf('\n## ', start + 1)
  const section = text.slice(start, next === -1 ? undefined : next)
  assert.ok(section.includes(LINK), 'the link belongs under What Fledge is, before the agent reads the backlog')
  assert.ok(existsSync(docUrl), `${LINK} must resolve to a file in the tree`)
})
