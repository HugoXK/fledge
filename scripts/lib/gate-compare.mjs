// #1108: the publisher matches a required job by *name*, so a head can keep the
// name and change what the job does. `scripts/lib/ci-ok-run.mjs` asks the API for
// the job list; a job called `mock-check` that runs `true` reports `success`, and
// `jobKey()` sees nothing unusual. A job-level `continue-on-error: true` is the
// same class one key over: the step fails, the job's conclusion says `success`.
//
// The fix compares the pull request's `.github/workflows/ci.yml` with the default
// branch's copy, inside the publisher that runs on `workflow_run` (so the code
// doing the comparison always comes from the default branch), and refuses every
// required job whose definition differs. Every key of the job is compared, not
// only `run:`/`uses:`, because any key can decide a conclusion.
//
// Only `timeout-minutes:` is allowlisted, and only because it cannot flip a
// conclusion: a shorter timeout fails a job, a longer one lets it finish.
// `name:` is *not* allowlisted. It is the value `jobKey()` matches against the
// required list, so renaming a required job while another job takes its old name
// is exactly the substitution this comparator exists to refuse. The job's
// display name is reserved for the required job, and a second head job claiming
// one required display name is a collision, refused by name.
//
// The comparison covers the whole file, not just the `jobs:` mapping. A
// top-level `defaults: run: shell: "true {0}"` or `env: NODE_OPTIONS:
// --require ./x.js` can change what every `run:` step does without touching a
// required job, so every top-level block other than `jobs:` must also match the
// base tree byte for byte. Adding a top-level block is a refusal too. Anything
// outside `jobs:`-and-allowlisted `timeout-minutes:` is deliberately refused,
// so widening that surface has to break `test/gateCompare.test.ts` rather than
// silently widen the gate.
//
// The aggregate job's `needs:` may *grow* — a head that adds a job of its own and
// waits on it is not weakening the aggregate — but every base dependency and
// every required job must still be in it, and the evaluator step must still be
// exactly `node base/scripts/ci-ok.mjs` with the gate checked out under
// `path: base`. That is the #855 invariant, now pinned against a head that
// rewrites the workflow that calls it.
//
// #1304: the aggregate's `steps:` are an exact sequence, not a prefix. #1276
// lets a required job gain a step at the end; the aggregate is carved out of
// that allowance because its own steps are what produce the verdict, so a step
// appended after the evaluator is the same tampering as one inserted before it.
// The refusal names `steps:` and the position, never the step's content.
//
// Fail closed: a duplicated top-level key, a duplicated job id, a duplicated job
// key, an unreadable line or an empty `jobs:` mapping is a refusal with a
// reason, never a skipped comparison.
//
// #1282: the aggregate is found by an accepted id set, never by one literal.
// `#1273` renamed `ci-ok` to `ci-ok-head`, so while branches still carry the old
// id the set is `['ci-ok-head', 'ci-ok']`. A head that declares none of them has
// removed the job the three checks below read, and a head that declares two has
// two candidates for one context: both are refusals naming what was looked for
// and what the head declares, because a lookup miss must never read as a pass.
// The success line names the id it actually checked.
//
// Nothing from a workflow text is echoed verbatim: a message names the file, a
// required job id or key name that matches `[A-Za-z0-9_-]{1,40}`, and nothing a
// `run:` body, a `name:` value or an `env:` value holds. That keeps a refusal
// readable without turning a file's bytes into request text.

import { REQUIRED_JOBS } from '../ci-ok.mjs'
import { PINNED, readAllowlist, repositoryOf } from './action-pins.mjs'

/** The one workflow this comparator reads, from both trees. */
export const GATE_COMPARE_FILE = '.github/workflows/ci.yml'

/** Keys a required job may change without being able to flip a conclusion. */
export const GATE_COMPARE_ALLOWED_KEYS = Object.freeze(['timeout-minutes'])

/**
 * The only `shell:` values a step may be changed to (#1323). Both make the
 * runner fail the step on the first failing command of a pipeline: `bash` is
 * the runner's `--noprofile --norc -eo pipefail {0}`, and the second string
 * spells that template out. The allowance is a change of the key on an existing
 * step; every other byte of the step still has to match. Compared byte for byte,
 * never by prefix or substring: `... || true` and `...; exit 0` would mask the
 * failure that `pipefail` is there to surface.
 */
export const GATE_COMPARE_STRENGTHENING_SHELLS = Object.freeze([
  'bash',
  'bash --noprofile --norc -eo pipefail {0}',
])

/** The step the aggregate must run, as the base tree spells it. */
export const REQUIRED_EVALUATOR = 'node base/scripts/ci-ok.mjs'

/** The aggregate id the base tree declares today. #1273 renamed it from
 *  `ci-ok`; the accepted set below keeps both while branches still carry the
 *  old id. */
export const AGGREGATE_JOB = 'ci-ok-head'

/**
 * Every aggregate id a head may declare while `#1273` moves the job from
 * `ci-ok` to `ci-ok-head`. Explicit data, not a fallback: an id outside this set
 * is never looked up, so a rename away from it is a refusal rather than a
 * skipped check. Narrow it in a later card, once no branch names the old id.
 */
export const AGGREGATE_JOBS = Object.freeze(['ci-ok-head', 'ci-ok'])

/** The label that records a reviewed workflow change (owner-applied). */
export const WORKFLOW_CHANGE_LABEL = 'ci-workflow-change'

/** A workflow text this comparator refuses to guess about. */
export class GateWorkflowError extends Error {
  constructor(message) {
    super(message)
    this.name = 'GateWorkflowError'
  }
}

const TOP_KEY = /^([A-Za-z0-9_-]{1,40}):(.*)$/
const JOB_ID = /^ {2}([A-Za-z0-9_-]+):[ \t]*(?:#.*)?$/
const JOB_KEY = /^ {4}([A-Za-z0-9_-]+):(.*)$/
const KEY_NAME = /^[A-Za-z0-9_-]{1,40}$/
// The base's own spelling of a matrix-derived display name, e.g.
// `test (${{ matrix.node }})`: the part before the expression is what every leg
// of that job reports, so it is reserved the way a literal name is.
const MATRIX_NAME = /^(.+)\(\$\{\{.*\}\}\)$/

// One refusal suffix, so a reader is told the same way out of every refusal. A
// labelled change is one of those ways: the label records a reviewed change but
// cannot turn the verdict green, because the publisher cannot verify a PASS.
const DOOR = `; a required job must match the base tree — merge the base branch into the head, or, for a reviewed workflow change, the owner applies \`${WORKFLOW_CHANGE_LABEL}\` to a change that takes the T3 path: a PASS at this tip with a \`Security:\` line. The verdict stays red either way, because the publisher cannot verify a PASS`

function stripTrailing(line) {
  return line.replace(/[ \t]+$/, '')
}

function unquote(value) {
  return value.replace(/^['"]/, '').replace(/['"]$/, '')
}

/**
 * The workflow text as its top-level blocks plus its jobs.
 *
 * `top` maps every column-0 key (`name:`, `on:`, `permissions:`, `concurrency:`,
 * `jobs:`, …) to the key line and everything nested under it, so the caller can
 * compare everything outside `jobs:` as well. `jobs` is the parsed `jobs:`
 * mapping. A column-0 line that is not `key:`, a duplicated key or a line nested
 * under no key is a refusal: this parser reads the file's shape rather than
 * guessing at YAML it does not understand.
 */
export function parseWorkflow(text) {
  if (typeof text !== 'string') throw new GateWorkflowError('the workflow text is not a string')
  const source = text.replace(/\r\n?/g, '\n').split('\n')
  const top = new Map()
  let current = null
  for (let index = 0; index < source.length; index += 1) {
    const line = stripTrailing(source[index])
    if (line.trim() === '') continue
    if (/^[ \t]*#/.test(line)) continue
    const topKey = TOP_KEY.exec(line)
    if (topKey !== null) {
      const name = topKey[1]
      if (top.has(name)) throw new GateWorkflowError(`the workflow declares \`${name}:\` at the top level twice`)
      current = { name, lines: [line] }
      top.set(name, current)
      continue
    }
    if (current === null) throw new GateWorkflowError('the workflow has content before its first top-level key')
    if (!/^[ \t]+\S/.test(line)) throw new GateWorkflowError('the workflow has a top-level line the comparator cannot read')
    current.lines.push(line)
  }
  const jobsBlock = top.get('jobs')
  if (jobsBlock === undefined) throw new GateWorkflowError('the workflow has no top-level `jobs:` mapping')
  return { top, jobs: parseJobsBlock(jobsBlock.lines) }
}

/**
 * The jobs of a workflow text, as `Map<jobId, { id, keys: Map<key, string[]> }>`.
 * A key's `lines` are the key line and everything nested under it, trailing
 * whitespace removed and blank/comment lines dropped, so two definitions compare
 * by their content rather than by their layout of blank space.
 */
export function parseWorkflowJobs(text) {
  return parseWorkflow(text).jobs
}

function parseJobsBlock(lines) {
  if (!/^jobs:[ \t]*(?:#.*)?$/.test(stripTrailing(lines[0]))) {
    throw new GateWorkflowError('the top-level `jobs:` is not a block mapping')
  }
  const jobs = new Map()
  let current = null
  let key = null
  for (const raw of lines.slice(1)) {
    const line = stripTrailing(raw)
    if (line.trim() === '') continue
    if (/^[ \t]*#/.test(line)) continue
    const jobId = JOB_ID.exec(line)
    if (jobId !== null) {
      const id = jobId[1]
      if (jobs.has(id)) throw new GateWorkflowError(`the workflow declares job \`${id}\` twice`)
      current = { id, keys: new Map() }
      jobs.set(id, current)
      key = null
      continue
    }
    if (current === null) throw new GateWorkflowError('the `jobs:` mapping has content before its first job id')
    const jobKey = JOB_KEY.exec(line)
    if (jobKey !== null) {
      const name = jobKey[1]
      if (current.keys.has(name)) throw new GateWorkflowError(`job \`${current.id}\` declares \`${name}:\` twice`)
      key = { name, lines: [line] }
      current.keys.set(name, key)
      continue
    }
    if (!/^ {5,}\S/.test(line)) throw new GateWorkflowError(`job \`${current.id}\` has a line the comparator cannot read`)
    if (key === null) throw new GateWorkflowError(`job \`${current.id}\` has content before its first key`)
    key.lines.push(line)
  }
  if (jobs.size === 0) throw new GateWorkflowError('the `jobs:` mapping is empty')
  for (const job of jobs.values()) {
    if (job.keys.size === 0) throw new GateWorkflowError(`job \`${job.id}\` has no keys`)
  }
  return jobs
}

/**
 * The job ids a `needs:` value names, from the inline flow list
 * (`[lint, test]`), the inline scalar (`changes`) or the block list. A line that
 * is neither a list item nor blank is a refusal, because guessing which job it
 * meant is how a dropped dependency would be missed.
 */
function needsIds(job) {
  const key = job.keys.get('needs')
  if (key === undefined) return []
  const ids = []
  const inline = key.lines[0].replace(/^[ \t]*needs:/, '').trim()
  if (inline.startsWith('[')) {
    if (!inline.endsWith(']')) throw new GateWorkflowError(`job \`${job.id}\` has a \`needs:\` list the comparator cannot read`)
    for (const part of inline.slice(1, -1).split(',')) {
      const value = unquote(part.trim())
      if (value !== '') ids.push(value)
    }
  } else if (inline !== '') {
    ids.push(unquote(inline))
  }
  for (const line of key.lines.slice(1)) {
    const item = /^[ \t]*-[ \t]*(.+?)[ \t]*$/.exec(line)
    if (item === null) throw new GateWorkflowError(`job \`${job.id}\` has a \`needs:\` entry the comparator cannot read`)
    ids.push(unquote(item[1]))
  }
  for (const id of ids) {
    if (!KEY_NAME.test(id)) throw new GateWorkflowError(`job \`${job.id}\` has a \`needs:\` entry that is not a job id`)
  }
  return [...new Set(ids)]
}

/**
 * Every command a `run:` step executes, one string per step: the inline value,
 * or the block scalar's lines joined by a newline. `uses:` steps contribute
 * nothing.
 */
function runCommands(job) {
  const key = job.keys.get('steps')
  if (key === undefined) return []
  const commands = []
  const lines = key.lines
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^([ \t]*)(?:-[ \t]+)?run:[ \t]*(.*)$/.exec(lines[index])
    if (match === null) continue
    const indent = match[1].length
    const value = match[2].trim()
    if (value === '' || /^[|>][+-]?$/.test(value)) {
      const block = []
      let next = index + 1
      for (; next < lines.length; next += 1) {
        const indented = /^[ \t]*/.exec(lines[next])[0].length
        if (lines[next].trim() !== '' && indented <= indent) break
        block.push(lines[next].trim())
      }
      commands.push(block.filter((line) => line !== '').join('\n'))
      index = next - 1
    } else {
      commands.push(value)
    }
  }
  return commands
}

// The key a reader has to look at first: the first line on which the two
// definitions differ, named only when it parses as a plain key. A step item
// (`- name: …`) is skipped rather than reported as the job's own `name:`,
// because it does not parse as a plain key and reporting it as one would name a
// different line of the job.
function differingKey(baseLines, headLines) {
  const length = Math.max(baseLines.length, headLines.length)
  for (let index = 0; index < length; index += 1) {
    if (baseLines[index] === headLines[index]) continue
    for (const line of [headLines[index], baseLines[index]]) {
      if (typeof line !== 'string') continue
      const match = /^[ \t]*([A-Za-z0-9_-]+):/.exec(line)
      if (match !== null && KEY_NAME.test(match[1])) return match[1]
    }
    return null
  }
  return null
}

/** The display name a finished run reports for a job: `name:` or the job id. */
function displayName(job) {
  const key = job.keys.get('name')
  if (key === undefined) return job.id
  return unquote(key.lines[0].replace(/^[ \t]*name:[ \t]*/, '').replace(/[ \t]+#.*$/, '').trim())
}

/** A display name this comparator can reason about, as opposed to an expression. */
function isLiteralName(value) {
  return value !== '' && !value.startsWith('|') && !value.startsWith('>') && !value.includes('${{')
}

/**
 * The individual list items under a job's `steps:`, each as its original lines.
 * The first `- ` line after `steps:` sets the list's indentation; a nested list
 * item inside a step is deeper, so it stays in that step's block.
 */
function stepBlocks(job) {
  const key = job.keys.get('steps')
  if (key === undefined) return []
  const lines = key.lines.slice(1)
  const blocks = []
  let current = null
  let itemIndent = null
  for (const line of lines) {
    const item = /^([ \t]*)-[ \t]+(.*)$/.exec(line)
    if (item !== null) {
      const indent = item[1].length
      if (itemIndent === null) itemIndent = indent
      if (indent === itemIndent) {
        if (current !== null) blocks.push(current)
        current = [line]
        continue
      }
    }
    if (current !== null) current.push(line)
  }
  if (current !== null) blocks.push(current)
  return blocks
}

/**
 * A step compared by content, with only the step's own leading indent removed.
 * Deeper whitespace stays significant: a `run: |` body line moved out of the
 * block scalar compares differently, which trimming every line would hide.
 */
function normalizeStep(block) {
  const first = block[0] ?? ''
  const indent = first.length - first.trimStart().length
  const strip = new RegExp(`^ {0,${String(indent)}}`)
  return block.map((line) => line.replace(strip, '').trimEnd()).join('\n')
}

/**
 * A step's own `shell:` entry, split from the rest of its lines. Only the key at
 * the step's key indent counts: a `shell:` line inside a `run: |` body is body
 * text and stays in `rest`, so it can never be mistaken for the key.
 */
function splitShell(step) {
  const lines = step.split('\n')
  const index = lines.findIndex((line, at) => at > 0 && /^ {2}shell:/.test(line))
  if (index === -1) return { rest: lines.join('\n'), shell: null }
  return {
    rest: [...lines.slice(0, index), ...lines.slice(index + 1)].join('\n'),
    // The raw remainder keeps the separator space: only `shell: bash` with
    // exactly one space is a match, so `shell:  bash` is refused too.
    shell: lines[index].slice('  shell:'.length),
  }
}

/**
 * The `uses:` line of a step: its key spelling, the reference, and the trailing
 * tag comment. A step carries at most one; a second one leaves `uses` null so
 * the caller refuses rather than picking between them.
 */
const STEP_USES_LINE = /^((?:- | {2})uses:[ \t]*)(\S+)([ \t]*#[ \t]*\S.*)?$/

function stepUses(step) {
  const lines = step.split('\n')
  const found = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = STEP_USES_LINE.exec(lines[index])
    if (match !== null) found.push({ index, key: match[1], reference: unquote(match[2] ?? ''), comment: (match[3] ?? '').trim() })
  }
  if (found.length !== 1) return null
  return { lines, ...found[0] }
}

/**
 * A pin bump is the one `uses:` change this comparator accepts (#1764): the same
 * action reference down to the `@`, both pins 40-hex and different, the trailing
 * tag comment present on both, that repository on the reviewed allowlist, and
 * every other byte of the step identical. Only the commit may move — the action
 * path including any subpath (`actions/cache/save` is not `actions/cache/restore`)
 * is compared, because a subpath change swaps one entry point for another and
 * that is a different action, not a newer one. The tag comment is text, not a
 * value: it moves with the version label, so its text is excluded from the
 * comparison and the accepted line says so rather than claiming every byte is
 * unchanged. The allowlist is read from the
 * tree the gate runs in (the base checkout), so a pull request cannot widen it
 * for itself. Returns null when the shape is not this allowance, in which case
 * the ordinary refusal is written; an unreadable allowlist refuses rather than
 * allows.
 */
function pinBump(baseStep, headStep, position, jobId, allow, tail = 'every other byte of the step unchanged') {
  const base = stepUses(baseStep)
  const head = stepUses(headStep)
  if (base === null || head === null) return null
  if (base.key !== head.key) return null
  if (!PINNED.test(base.reference) || !PINNED.test(head.reference)) return null
  if (base.comment === '' || head.comment === '') return null
  const baseRepo = repositoryOf(base.reference).toLowerCase()
  const headRepo = repositoryOf(head.reference).toLowerCase()
  if (baseRepo !== headRepo) return null
  if (allow === null || !allow.has(baseRepo)) return null
  // The reference minus its pin: `actions/cache/save@<sha>` keeps `/save`, so a
  // subpath swap cannot ride in as a bump of whichever entry point matched the
  // repository (`repositoryOf` truncates at two segments).
  const baseAt = base.reference.indexOf('@')
  const headAt = head.reference.indexOf('@')
  const basePath = base.reference.slice(0, baseAt)
  if (basePath !== head.reference.slice(0, headAt)) return null
  // A bump changes exactly two things on the `uses:` line: the pin and the tag
  // comment text that names the version that pin carries. Rewrite both and leave
  // everything else — the key's spelling, quoting, indentation, and every other
  // byte of the step — inside the comparison.
  const canonical = (uses) =>
    uses.lines
      .map((line, at) =>
        at === uses.index ? line.replace(uses.reference, `${basePath}@<pin>`).replace(uses.comment, '#<tag>') : line,
      )
      .join('\n')
  if (canonical(base) !== canonical(head)) return null
  const from = base.reference.slice(baseAt + 1)
  const to = head.reference.slice(headAt + 1)
  if (from === to) return null
  return `accepts \`uses:\` on step ${String(position)} of required job \`${jobId}\`: ${baseRepo} ${from} -> ${to} (allowlisted action, the same action path, both sides a full-sha pin, the tag comment moves with it, ${tail})`
}

/** The reviewed allowlist as a lower-cased set, or null when it cannot be read. */
function allowedActions() {
  try {
    return new Set(readAllowlist().map((entry) => entry.toLowerCase()))
  } catch {
    return null
  }
}

/**
 * A step's own keys mapped to their lines, so a refusal can name the key whose
 * bytes differ instead of saying only that the step changed. A deeper line
 * belongs to the key above it (a `run: |` body line included).
 */
function stepKeyLines(step) {
  const map = new Map()
  let current = null
  for (const line of step.split('\n')) {
    const item = /^- ([A-Za-z0-9_-]+):/.exec(line)
    const key = /^ {2}([A-Za-z0-9_-]+):/.exec(line)
    const name = item !== null ? item[1] : key !== null ? key[1] : null
    if (name !== null) {
      current = name
      if (!map.has(name)) map.set(name, [])
      map.get(name).push(line)
      continue
    }
    if (current !== null) map.get(current).push(line)
  }
  return map
}

/** The first key whose bytes differ between two steps, for the refusal. */
function differingStepKey(baseStep, headStep) {
  const base = stepKeyLines(baseStep)
  const head = stepKeyLines(headStep)
  for (const [name, lines] of base) {
    const other = head.get(name)
    if (other === undefined || other.join('\n') !== lines.join('\n')) return name
  }
  for (const name of head.keys()) {
    if (!base.has(name)) return name
  }
  return null
}

/**
 * The `shell:` half of a step comparison, decided before the pin allowance looks
 * at the rest of the step. Two allowances exist and they are independent: the
 * strengthening list (#1323) and the pin bump (#1764). `splitShell` removes the
 * key from both sides, so leaving this decision to the `rest` comparison would
 * let a moved pin hide a `shell:` the list refuses — the accepted line then says
 * "every other byte of the step unchanged" in the same diff that falsifies it
 * (#1773). Returns null when the head's shell is an accepted value or unchanged.
 */
function shellProblem(baseShell, headShell, position) {
  if (baseShell === headShell) return null
  const strengthened =
    headShell !== null &&
    GATE_COMPARE_STRENGTHENING_SHELLS.some((value) => headShell === ` ${value}`)
  if (strengthened) return null
  const accepted = `(${GATE_COMPARE_STRENGTHENING_SHELLS.join(', ')})`
  const to = headShell === null ? 'none' : `\`${headShell.trim()}\``
  if (baseShell === null) {
    return `changes \`shell:\` on step ${String(position)} to ${to}, a value outside the accepted strengthenings ${accepted}`
  }
  return `changes \`shell:\` on step ${String(position)} from \`${baseShell.trim()}\` to ${to}, a value outside the accepted strengthenings ${accepted}`
}

/**
 * One base step against the head step in its place. Identical text is the only
 * unchanged shape; otherwise the head may gain or change `shell:` to one of the
 * accepted strengthening values, and only when every other byte of the step
 * stays identical (#1323). The accepted value is compared byte for byte, so a
 * template with a command appended is refused. A pin bump is the other accepted
 * shape (#1764), and it must still hold when the shell moved to an accepted
 * value: the two allowances are independent, not alternatives (#1773).
 * Everything else is refused with the key that differs, because the refusal is
 * written from the head's file.
 */
function stepProblem(baseStep, headStep, position, jobId, allow, accepted) {
  if (baseStep === headStep) return null
  const base = splitShell(baseStep)
  const head = splitShell(headStep)
  const shell = shellProblem(base.shell, head.shell, position)
  if (shell !== null) return shell
  if (base.rest === head.rest) return null
  // The accepted sentence must describe only what was compared: `rest` excludes
  // the `shell:` line, so a shell that moved within the accepted values is named
  // instead of being folded into "every other byte" (#1773).
  const tail =
    base.shell === head.shell
      ? 'every other byte of the step unchanged'
      : `\`shell:\` also moved from \`${String(base.shell).trim()}\` to \`${String(head.shell).trim()}\` within the accepted strengthenings`
  const bump = pinBump(base.rest, head.rest, position, jobId, allow, tail)
  if (bump !== null) {
    if (!accepted.includes(bump)) accepted.push(bump)
    return null
  }
  const key = differingStepKey(base.rest, head.rest)
  return key === null
    ? `changes the step at position ${String(position)}`
    : `changes \`${key}:\` on step ${String(position)}`
}

/**
 * The base steps must be a prefix of the head's steps: every base step survives,
 * in the same order and at the same position, so a step may only be added after
 * the last base step. A subsequence match would allow a step inserted ahead of a
 * base step — #1270's review showed a head can then put
 * `npm pkg set scripts.test='exit 0'` before `npm test` and keep the base text
 * matching — so position, not mere presence, is the invariant. A base step may
 * differ from its head counterpart only in an accepted strengthening `shell:`
 * or an accepted pin bump (`pinBump`).
 */
function stepsProblem(baseJob, headJob, allow, accepted) {
  const head = stepBlocks(headJob).map(normalizeStep)
  const base = stepBlocks(baseJob).map(normalizeStep)
  if (head.length < base.length) {
    return `changes \`steps:\` from the base tree in ${GATE_COMPARE_FILE}${DOOR} (the head removes a base step; the base steps must stay a prefix)`
  }
  for (let index = 0; index < base.length; index += 1) {
    const problem = stepProblem(base[index], head[index], index + 1, headJob.id, allow, accepted)
    if (problem !== null) {
      return `changes \`steps:\` from the base tree in ${GATE_COMPARE_FILE}${DOOR} (${problem}; the base steps must stay a prefix, so a step may only be added after the last base step)`
    }
  }
  return null
}

/**
 * The aggregate's step list has to match the base exactly: no step may be added,
 * removed, reordered or rewritten. #1276 lets a required job grow at the end,
 * and the aggregate is carved out on purpose — its last steps are what decide
 * the verdict the gate reads, so an appended step is the same class of tampering
 * as an inserted one. The clause names the key and the position, never the
 * step's content, because the refusal is written from the head's file.
 */
function stepSequenceProblem(baseJob, headJob) {
  const base = stepBlocks(baseJob).map(normalizeStep)
  const head = stepBlocks(headJob).map(normalizeStep)
  const baseLength = base.length
  const headLength = head.length
  let prefix = 0
  while (prefix < baseLength && prefix < headLength && base[prefix] === head[prefix]) prefix += 1
  if (prefix === baseLength && prefix === headLength) return null
  if (headLength > baseLength) {
    let suffix = 0
    const shorter = Math.min(baseLength - prefix, headLength - prefix)
    while (suffix < shorter && base[baseLength - 1 - suffix] === head[headLength - 1 - suffix]) suffix += 1
    if (prefix === baseLength) {
      return `adds a step after the base steps (position ${String(prefix + 1)} of ${String(headLength)}; the base has ${String(baseLength)})`
    }
    if (prefix + suffix >= baseLength) return `adds a step before the base step at position ${String(prefix + 1)}`
    return `adds a step at position ${String(prefix + 1)}`
  }
  if (headLength < baseLength) return `removes the base step at position ${String(prefix + 1)}`
  const restOfBase = base.slice(prefix).sort()
  const restOfHead = head.slice(prefix).sort()
  const sameContent = restOfBase.every((step, index) => step === restOfHead[index])
  return sameContent
    ? `reorders the step at position ${String(prefix + 1)}`
    : `rewrites the step at position ${String(prefix + 1)}`
}

// The job ids a head declares, for the refusal that has to say what it found
// instead of an accepted aggregate id. Only ids that parse as a plain name are
// quoted; any other is counted rather than echoed.
function declaredJobIds(jobs) {
  const named = []
  let unquoted = 0
  for (const id of jobs.keys()) {
    if (KEY_NAME.test(id)) named.push(`\`${id}\``)
    else unquoted += 1
  }
  const list = named.length === 0 ? 'no job id the comparator can name' : named.join(', ')
  return unquoted === 0 ? list : `${list} (and ${String(unquoted)} more it will not quote)`
}

/**
 * Compare the head's workflow with the base tree's. `ok` is true only when every
 * top-level block other than `jobs:` matches, every required job is defined
 * identically (allowlisted keys aside, and a step's `uses:` may change only as
 * an accepted pin bump, which is reported in `accepted`), every required display
 * name belongs to exactly one job, exactly one accepted aggregate id is
 * declared, and that aggregate depends on every required job and runs the base
 * evaluator.
 */
export function compareGate({ base, head, required = REQUIRED_JOBS, allowlist } = {}) {
  const problems = []
  const accepted = []
  const allow = allowlist === undefined ? allowedActions() : new Set(allowlist.map((entry) => entry.toLowerCase()))
  const refuse = (message) => {
    if (!problems.includes(message)) problems.push(message)
  }
  const refuseAll = (message) => ({ ok: false, problems: [message], lines: [], accepted: [] })

  let baseTree
  let headTree
  try {
    baseTree = parseWorkflow(base)
  } catch (error) {
    return refuseAll(`the base tree's ${GATE_COMPARE_FILE} cannot be compared (${error.message}); the gate is not guessed at`)
  }
  try {
    headTree = parseWorkflow(head)
  } catch (error) {
    return refuseAll(`the pull request's ${GATE_COMPARE_FILE} cannot be compared (${error.message}); the gate is not guessed at`)
  }

  // Everything outside `jobs:` is compared byte for byte. A top-level
  // `defaults:` or `env:` decides how every `run:` step executes, so a head that
  // changes one has changed the body of every required job without touching it.
  for (const [name, baseBlock] of baseTree.top) {
    if (name === 'jobs') continue
    const headBlock = headTree.top.get(name)
    if (headBlock === undefined) {
      refuse(`the pull request's ${GATE_COMPARE_FILE} loses the top-level \`${name}:\` block${DOOR}`)
      continue
    }
    if (baseBlock.lines.join('\n') !== headBlock.lines.join('\n')) {
      refuse(`the pull request's ${GATE_COMPARE_FILE} changes the top-level \`${name}:\` block${DOOR}`)
    }
  }
  for (const name of headTree.top.keys()) {
    if (name === 'jobs' || baseTree.top.has(name)) continue
    refuse(`the pull request's ${GATE_COMPARE_FILE} gains a top-level \`${name}:\` block${DOOR}`)
  }

  const baseJobs = baseTree.jobs
  const headJobs = headTree.jobs
  const requiredIds = Array.isArray(required) ? required.filter((id) => typeof id === 'string') : []
  const allowlisted = new Set(GATE_COMPARE_ALLOWED_KEYS)

  for (const id of requiredIds) {
    const baseJob = baseJobs.get(id)
    if (baseJob === undefined) {
      refuse(`the base tree's ${GATE_COMPARE_FILE} has no required job \`${id}\`, so this pull request cannot be judged against it`)
      continue
    }
    const headJob = headJobs.get(id)
    if (headJob === undefined) {
      refuse(`required job \`${id}\` is absent from the pull request's ${GATE_COMPARE_FILE}${DOOR}`)
      continue
    }
    for (const [name, baseKey] of baseJob.keys) {
      if (allowlisted.has(name)) continue
      const headKey = headJob.keys.get(name)
      if (headKey === undefined) {
        refuse(`required job \`${id}\` loses \`${name}:\` in the pull request's ${GATE_COMPARE_FILE}${DOOR}`)
        continue
      }
      // The aggregate may wait on more than the base did, but never on less:
      // `needsIds` has already refused a list it cannot read. Any accepted id
      // counts, so `#1273`'s rename does not lose the allowance.
      if (AGGREGATE_JOBS.includes(id) && name === 'needs') {
        const headNeeds = needsIds(headJob)
        for (const dependency of needsIds(baseJob)) {
          if (!headNeeds.includes(dependency)) {
            refuse(`the pull request's \`${id}\` does not depend on required job \`${dependency}\``)
          }
        }
        continue
      }
      // `steps:` may grow only at the end: the base list has to stay a prefix,
      // so a step added after the last base step is a strengthening while one
      // inserted before or between base steps is refused. The comparator cannot
      // allow an arbitrary pre-step; a step that must run first has to come from
      // the base tree, not from the head being judged. A base step may gain or
      // change one `shell:` value, and only to an accepted strengthening
      // (#1323); every other byte of that step stays compared.
      if (name === 'steps') {
        const problem = stepsProblem(baseJob, headJob, allow, accepted)
        if (problem !== null) refuse(`required job \`${id}\` ${problem}`)
        continue
      }
      if (baseKey.lines.join('\n') === headKey.lines.join('\n')) continue
      const key = differingKey(baseKey.lines, headKey.lines)
      refuse(
        key === null
          ? `required job \`${id}\` differs from the base tree in ${GATE_COMPARE_FILE}${DOOR}`
          : `required job \`${id}\` changes \`${key}:\` from the base tree in ${GATE_COMPARE_FILE}${DOOR}`,
      )
    }
    for (const name of headJob.keys.keys()) {
      if (allowlisted.has(name) || baseJob.keys.has(name)) continue
      refuse(`required job \`${id}\` gains \`${name}:\` in the pull request's ${GATE_COMPARE_FILE}${DOOR}`)
    }
  }

  // A required job is matched by the display name the API reports, so that name
  // has to belong to exactly one job. Two head jobs claiming one required name
  // are merged into one `needs` entry, and the extra job may report `success`
  // while the real one is skipped — that is the substitution this refuses.
  for (const id of requiredIds) {
    const baseJob = baseJobs.get(id)
    if (baseJob === undefined) continue
    const baseName = displayName(baseJob)
    const matrix = MATRIX_NAME.exec(baseName)
    for (const job of headJobs.values()) {
      if (job.id === id) continue
      const candidate = displayName(job)
      if (candidate === '') continue
      const claims = isLiteralName(candidate)
        ? isLiteralName(baseName)
          ? candidate === baseName
          : matrix !== null
            ? candidate.startsWith(`${matrix[1]}(`) && candidate.endsWith(')') && candidate.length > matrix[1].length + 2
            : false
        : candidate === baseName
      if (claims) {
        refuse(`the pull request's ${GATE_COMPARE_FILE} lets job \`${job.id}\` claim the display name of required job \`${id}\`${DOOR}`)
      }
    }
  }

  // Two jobs with one display name are merged into one result whatever the name
  // is, so the duplication itself is refused rather than only its required-name
  // case.
  const identities = new Map()
  for (const job of headJobs.values()) {
    const identity = displayName(job)
    const seen = identities.get(identity)
    if (seen === undefined) {
      identities.set(identity, job.id)
      continue
    }
    refuse(`the pull request's ${GATE_COMPARE_FILE} gives jobs \`${seen}\` and \`${job.id}\` the same display name${DOOR}`)
  }

  // The aggregate is found by an accepted id, never by one literal. A head that
  // declares none of them has removed the job the three checks below read; a
  // head that declares two has two candidates for the same context. Both are
  // refusals — a lookup miss is "not checked", which is exactly what a green
  // verdict must not mean.
  const aggregateIds = AGGREGATE_JOBS.filter((id) => headJobs.has(id))
  let aggregateClause = ''
  if (aggregateIds.length === 0) {
    const looked = AGGREGATE_JOBS.map((id) => `\`${id}\``).join(' or ')
    refuse(`the pull request's ${GATE_COMPARE_FILE} declares no aggregate job the gate accepts (looked for ${looked}; the head declares ${declaredJobIds(headJobs)}), so the aggregate checks are not skipped${DOOR}`)
  } else if (aggregateIds.length > 1) {
    refuse(`the pull request's ${GATE_COMPARE_FILE} declares more than one aggregate job (\`${aggregateIds.join('` and `')}\`), so the gate cannot tell which one it checks${DOOR}`)
  } else {
    const aggregateId = aggregateIds[0]
    const aggregate = headJobs.get(aggregateId)
    // Pin the aggregate's own shape, not only its command string: a step
    // inserted between the `path: base` checkout and the evaluator could
    // rewrite the evaluator it is about to run. The base's accepted id may
    // differ from the head's after #1273's rename, so the comparison is
    // against the base's aggregate and it skips `name:` only on that rename;
    // `needs` growth is checked below.
    const baseAggregateIds = AGGREGATE_JOBS.filter((id) => baseJobs.has(id))
    const baseAggregate = baseAggregateIds.length === 1 ? baseJobs.get(baseAggregateIds[0]) : undefined
    if (baseAggregateIds.length === 0) {
      const looked = AGGREGATE_JOBS.map((id) => `\`${id}\``).join(' or ')
      refuse(`the base tree's ${GATE_COMPARE_FILE} declares no aggregate job the gate accepts (looked for ${looked}), so this pull request cannot be judged against it`)
    } else if (baseAggregateIds.length > 1) {
      refuse(`the base tree's ${GATE_COMPARE_FILE} declares more than one aggregate job (\`${baseAggregateIds.join('` and `')}\`), so the gate cannot tell which one it checks`)
    }
    if (baseAggregate !== undefined) {
      for (const [name, baseKey] of baseAggregate.keys) {
        if (allowlisted.has(name)) continue
        const headKey = aggregate.keys.get(name)
        if (headKey === undefined) {
          refuse(`the pull request's \`${aggregateId}\` loses \`${name}:\` in ${GATE_COMPARE_FILE}${DOOR}`)
          continue
        }
        if (name === 'needs') continue
        if (name === 'name' && baseAggregate.id !== aggregate.id) continue
        if (name === 'steps') {
          const problem = stepSequenceProblem(baseAggregate, aggregate)
          if (problem !== null) {
            refuse(`the pull request's \`${aggregateId}\` changes \`steps:\` from the base tree in ${GATE_COMPARE_FILE}${DOOR} (the aggregate's steps must match the base exactly: the head ${problem})`)
          }
          continue
        }
        if (baseKey.lines.join('\n') === headKey.lines.join('\n')) continue
        const key = differingKey(baseKey.lines, headKey.lines)
        refuse(
          key === null
            ? `the pull request's \`${aggregateId}\` differs from the base tree in ${GATE_COMPARE_FILE}${DOOR}`
            : `the pull request's \`${aggregateId}\` changes \`${key}:\` from the base tree in ${GATE_COMPARE_FILE}${DOOR}`,
        )
      }
      for (const name of aggregate.keys.keys()) {
        if (allowlisted.has(name) || baseAggregate.keys.has(name)) continue
        refuse(`the pull request's \`${aggregateId}\` gains \`${name}:\` in ${GATE_COMPARE_FILE}${DOOR}`)
      }
    }
    const headNeeds = needsIds(aggregate)
    for (const id of requiredIds) {
      if (!headNeeds.includes(id)) refuse(`the pull request's \`${aggregateId}\` does not depend on required job \`${id}\``)
    }
    if (!runCommands(aggregate).includes(REQUIRED_EVALUATOR)) {
      refuse(`the pull request's \`${aggregateId}\` does not run the base evaluator \`${REQUIRED_EVALUATOR}\``)
    }
    const checkout = /^[ \t]*path:[ \t]*base[ \t]*$/
    if (!aggregate.keys.get('steps')?.lines.some((line) => checkout.test(line))) {
      refuse(`the pull request's \`${aggregateId}\` does not check the gate out under \`path: base\``)
    }
    aggregateClause = `\`${aggregateId}\` runs \`${REQUIRED_EVALUATOR}\``
  }

  if (problems.length > 0) return { ok: false, problems, lines: [], accepted: [] }
  return {
    ok: true,
    problems: [],
    accepted,
    lines: [
      `gate-compare: the pull request's ${GATE_COMPARE_FILE} matches the base tree outside \`jobs:\`, defines all ${String(requiredIds.length)} required job(s) as the base tree does (allowlisted: ${GATE_COMPARE_ALLOWED_KEYS.join(', ')}), gives each required display name to one job, and ${aggregateClause}`,
    ],
  }
}

