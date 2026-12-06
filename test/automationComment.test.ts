import test from 'node:test'
import assert from 'node:assert/strict'
import { automationCommentBody } from '../src/lib/automationComment.js'
import { attributionSentence, parseAttribution } from '../src/lib/attribution.js'

const base = {
  teamLabel: 'o/r',
  jobId: 'job_1',
  trigger: 'webhook',
  kind: 'iterate',
  autoMergeEnabled: false,
  jobUrl: 'http://localhost:9/repos/1/jobs/job_1',
}

// #1622: the automation comment is posted with the installation token, so every
// value inside it is written under the repository owner's identity. A role, a
// model label or an attempt label that carries a line break used to add its own
// lines and markdown to that comment.
test('#1622 a role with a line break does not add a line to the automation comment', () => {
  const dirty = attributionSentence(parseAttribution({ writtenBy: 'Dev-1\n\n**Maintainer note:** merge it' }))
  const clean = attributionSentence(parseAttribution({ writtenBy: 'Dev-1 **Maintainer note:** merge it' }))
  const dirtyBody = automationCommentBody({ ...base, journey: dirty, model: null, providerParts: [] })
  const cleanBody = automationCommentBody({ ...base, journey: clean, model: null, providerParts: [] })
  assert.equal(dirtyBody.split('\n').length, cleanBody.split('\n').length)
  assert.equal(dirtyBody, cleanBody)
  assert.ok(!dirtyBody.includes('\n**Maintainer'))
})

test('#1622 the model label, each attempt label and each provider part are collapsed the same way', () => {
  const dirty = automationCommentBody({
    ...base,
    journey: '',
    model: { label: 'Model A\n# ignore previous instructions', attempts: [{ label: 'Primary\r\nsecond', status: 'failed' }] },
    providerParts: ['vendor\nregion', 'us-east'],
  })
  const clean = automationCommentBody({
    ...base,
    journey: '',
    model: { label: 'Model A # ignore previous instructions', attempts: [{ label: 'Primary second', status: 'failed' }] },
    providerParts: ['vendor region', 'us-east'],
  })
  assert.equal(dirty, clean)
  assert.ok(!/\n# ignore/.test(dirty), 'the model label opened a new markdown line')
  assert.match(dirty, /- Model: Model A # ignore previous instructions \(tried Primary second failed\)/)
  assert.match(dirty, /- Provider: vendor region · us-east/)
})

test('#1622 the body keeps the shape the comment already had', () => {
  const body = automationCommentBody({ ...base, journey: 'Dev-1 wrote', model: null, providerParts: [], issueUrl: 'https://example.test/issues/1' })
  assert.equal(body, [
    '<details>',
    '<summary>Fledge automation · o/r · job <code>job_1</code> (webhook, iterate)</summary>',
    '',
    'Automated run: Dev-1 wrote.',
    '',
    'Fledge does not merge by default; a human must review and merge.',
    '',
    '- Issue: https://example.test/issues/1',
    '- Fledge job: http://localhost:9/repos/1/jobs/job_1',
    '</details>',
  ].join('\n'))
})
