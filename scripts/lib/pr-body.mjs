// The pull request body rules, free of the GitHub API so the suite can call
// them directly. scripts/pr-lint.mjs is the only caller in the workflow.
//
// Two lists, two meanings:
//   policy.authors  — who may be *named* as a pull request's author (this file)
//   policy.writers  — who may *author a verdict* (scripts/lib/review-gate.mjs)
// Adding a name to `authors` grants attribution only: the gate never reads it,
// so naming a bot in a body cannot widen who may author a conclusion. When a
// base branch predates the split, `authors` falls back to `writers`, so a pull
// request cannot widen its own rules by adding the key.

export function firstLine(body) {
  return (
    String(body ?? '')
      .split(/\r?\n/)
      .find((line) => line.trim() !== '') ?? ''
  )
}

const RAN = /(^|\n)[ \t]*Ran(?:[ \t]*\([^)\n]*\))?[ \t]*[:：]([^\n]*)/
const NOT_RUN = /(^|\n)[ \t]*Not run(?:[ \t]*\([^)\n]*\))?[ \t]*[:：]([^\n]*)/i
const RAN_HEADING = /^[ \t]*#{1,6}[ \t]+Ran\b[^\n]*/im
const NOT_RUN_HEADING = /^[ \t]*#{1,6}[ \t]+Not run\b[^\n]*/im

// A code fence quotes a shape, so a line inside one is never evidence about what
// was executed (#1294). The two evidence rules therefore read the prose view,
// with fenced and indented blocks removed (#1807); everything else in this file
// reads the body as written.
//
// The scan follows CommonMark narrowly: a fence opens with three or more
// backticks or tildes at up to three spaces of indent — or after one list or
// block-quote marker, which is where GitHub also renders a fence (#1303) — and
// closes on the same character with at least the same run length and nothing
// else on its line. An unterminated fence runs to the end of the body — the
// fail-closed answer for a body whose author meant to quote something and did
// not close it.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

// #1303: a fence is also a fence when it is the content of one list or
// block-quote item — GitHub renders `- ``` ` and `> ``` ` as code, so the
// scanner has to see the opener, or the quoted `Ran:` counts as evidence and the
// two-space close later reads as a new opener. One container level is stripped
// before the *open* pattern on every line, because the opener is what carries
// the marker; evidence lines are still kept as written.
const CONTAINER_PREFIX = /^( {0,3})(?:(?:([-*+])|(\d{1,9})[.)])[ \t]+|(>)[ \t]?)/

function containerOf(line) {
  const match = CONTAINER_PREFIX.exec(line)
  if (match === null) return null
  const marker = match[2] !== undefined ? 'bullet' : match[3] !== undefined ? 'ordered' : 'quote'
  return { indent: match[1].length, marker, text: line.slice(match[0].length) }
}

function fenceText(line) {
  const container = containerOf(line)
  return container === null ? line : container.text
}

// #1793: the one fence view every reference rule reads. `pr-lint` used to read
// the same body three ways — this scanner for `Ran:`, one regex in
// `pr-bundle.mjs`, and the raw body for the tracking/no-issue/size rules — so a
// quoted `Fixes #N` was a claim in one place and code in another. Exporting the
// scan makes the scanner, not the caller, the definition.
export function unfenced(body) {
  const kept = []
  let fence = null
  for (const line of String(body ?? '').split(/\r?\n/)) {
    if (fence === null) {
      const opener = fenceText(line)
      const open = FENCE_OPEN.exec(opener)
      if (open === null) {
        kept.push(line)
        continue
      }
      // Whether this fence lives inside a container is part of its state. A
      // fence opened by a marker may be closed by a bare run or by a run that
      // carries the same level and kind of marker; a plain fence may not — inside
      // it a line like `- ``` ` is content, and letting it close the fence would
      // turn the following quoted text into evidence (#1303's review).
      fence = { char: open[1][0], length: open[1].length, container: containerOf(line) }
      continue
    }
    // #1907: a nested marker (`  - ``` ` inside `- ``` `) is deeper than the
    // container the fence opened in, so it is content, not a close.
    let close = FENCE_CLOSE.exec(line)
    if (close === null && fence.container !== null) {
      const container = containerOf(line)
      if (container !== null && container.indent === fence.container.indent && container.marker === fence.container.marker) {
        close = FENCE_CLOSE.exec(container.text)
      }
    }
    if (close !== null && close[1][0] === fence.char && close[1].length >= fence.length) fence = null
  }
  return kept.join('\n')
}

// #1849: a comment is invisible in the rendered body, so it is not prose either.
// The scan below is one pass in document order over the text that survives the
// fence and indented-code views: a comment and a code span each open where they
// appear, and the first opener owns its text until its own closer. Two passes
// would be the worse bug — stripping comments first lets a code span that quotes
// `<!--` open a comment over the visible body. An unclosed comment runs to the
// end of the body, the fail-closed answer CommonMark gives it.
const COMMENT_OPEN = '<!--'
const COMMENT_CLOSE = '-->'

/** The first backtick run of exactly `length` at or after `from`, or -1. */
function backtickRunAt(text, from, length) {
  for (let index = from; index < text.length; index += 1) {
    if (text[index] !== '`') continue
    let end = index
    while (end < text.length && text[end] === '`') end += 1
    if (end - index === length) return index
    index = end - 1
  }
  return -1
}

/** The line breaks of a removed span, so two visible lines never merge into one. */
function lineBreaks(fragment) {
  return fragment.replace(/[^\n]+/g, '')
}

function stripInline(text) {
  let kept = ''
  let index = 0
  while (index < text.length) {
    if (text.startsWith(COMMENT_OPEN, index)) {
      const close = text.indexOf(COMMENT_CLOSE, index + COMMENT_OPEN.length)
      const end = close === -1 ? text.length : close + COMMENT_CLOSE.length
      kept += lineBreaks(text.slice(index, end))
      index = end
      continue
    }
    if (text[index] === '`') {
      let end = index
      while (end < text.length && text[end] === '`') end += 1
      const length = end - index
      const close = backtickRunAt(text, end, length)
      if (close === -1) {
        // An unmatched run is literal text in CommonMark, not a code span.
        kept += text.slice(index, end)
        index = end
        continue
      }
      kept += lineBreaks(text.slice(index, close + length))
      index = close + length
      continue
    }
    kept += text[index]
    index += 1
  }
  return kept
}

const LIST_ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+)/
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/

// #1793/#1813: an indented run is code only where CommonMark opens a code block.
// It cannot interrupt a paragraph, so a run that continues one stays prose; a
// heading is not a paragraph, so a run directly under an ATX heading is code
// without a blank line. Inside a list item the block is measured from the item's
// content column and needs four more, which keeps a continued paragraph at four
// spaces in as prose — `     Fixes #5` under a list is a claim GitHub acts on.
function stripIndentedCode(text) {
  const kept = []
  let listContent = 0
  let blockStart = true
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      kept.push(line)
      blockStart = true
      continue
    }
    const indent = /^[ \t]*/.exec(line)?.[0] ?? ''
    const width = indent.includes('\t') ? indent.length * 4 : indent.length
    if (blockStart && width >= (listContent > 0 ? listContent + 4 : 4)) {
      // The block runs until a line indents less, so a dropped line leaves the
      // next one opening a block too.
      continue
    }
    kept.push(line)
    blockStart = ATX_HEADING.test(line)
    const item = LIST_ITEM.exec(line)
    if (item !== null) listContent = item[1].length + item[2].length + item[3].length
    else if (width === 0) listContent = 0
  }
  return kept.join('\n')
}

// The body as prose: fenced blocks, indented code blocks, HTML comments and
// inline code spans removed. Each of them quotes a shape or is invisible rather
// than stating something the reader can see (#1294, #1807, #1849).
export function proseOnly(body) {
  return stripInline(stripIndentedCode(unfenced(body)))
}

// #1807: an indented block quotes a shape exactly as a fence does, so the
// evidence rules read the prose view too — a `Ran:` that exists only in one is a
// template, not a run.
export function hasRanSection(body) {
  return RAN.test(proseOnly(body))
}

export function hasNotRunSection(body) {
  return NOT_RUN.test(proseOnly(body))
}

// #1852: the marker is a header, and evidence is what it carries. `checkBody`
// used to stop at the word, so `Ran:` with nothing under it satisfied the rule
// while the body named no command at all. A section's body is the marker line's
// own remainder plus every following line up to the next evidence marker; it is
// read from the prose view, so a command quoted in a fence is still a template
// (#1807). The marker's existence stays `hasRanSection`/`hasNotRunSection`'s
// answer — only the body check asks for content.
const EVIDENCE_MARKER = /^[ \t]*(?:Ran(?:[ \t]*\([^)\n]*\))?|Not run(?:[ \t]*\([^)\n]*\))?)[ \t]*[:：]/i

function sectionBody(prose, marker) {
  const match = marker.exec(prose)
  if (match === null) return ''
  const lines = []
  for (const line of prose.slice(match.index + match[0].length).split('\n').slice(1)) {
    if (EVIDENCE_MARKER.test(line)) break
    lines.push(line)
  }
  return [match[2] ?? '', ...lines].join('\n')
}

export function ranHeading(body) {
  return RAN_HEADING.exec(unfenced(body))?.[0]?.trim() ?? null
}

export function notRunHeading(body) {
  return NOT_RUN_HEADING.exec(unfenced(body))?.[0]?.trim() ?? null
}

export function attributionList(policy) {
  // The key's presence decides, not its length: an empty `authors` list means
  // no body may name an author, and falling back to `writers` there would
  // silently widen the rule this file exists to keep narrow.
  if (Array.isArray(policy?.authors)) {
    return { name: 'authors', names: policy.authors.map((name) => String(name)) }
  }
  const writers = Array.isArray(policy?.writers) ? policy.writers : []
  return { name: 'writers', names: writers.map((name) => String(name)) }
}

export function checkAttribution(body, policy) {
  const writer = /^\s*Written-by:\s*(.+)$/im.exec(String(body ?? ''))?.[1]?.trim() ?? ''
  if (writer === '') return null
  const { name, names } = attributionList(policy)
  if (names.map((entry) => entry.toLowerCase()).includes(writer.toLowerCase())) return null
  return `Written-by "${writer}" is not in the ${name} list of .github/agent/review-policy.json`
}

// The dependency-bump exemption (#982).
//
// A generated dependency bump cannot carry a signature, a `Ran:` line or an
// issue reference: dependabot writes that body upstream and nobody here may
// rewrite it, so the four body rules would keep the pull request red forever.
// The exemption is the *pair* — this exact author login and the generator's own
// first line — and never a label, a branch prefix, or `dependabot` appearing
// somewhere in the text: a label is rights a human can grant itself, and a
// substring is something any body can contain.
const DEPENDABOT_LOGIN = 'dependabot[bot]'
const DEPENDABOT_FIRST_LINE = /^Bumps /

export function isDependabotBump(body, author) {
  if (String(author ?? '') !== DEPENDABOT_LOGIN) return false
  return DEPENDABOT_FIRST_LINE.test(firstLine(body).trim())
}

// The three body checks plus attribution, in the order pr-lint reports them.
// A `Ran:` heading is rejected as a heading rather than reported as a missing
// section: the check reads a line that starts with `Ran:`, which is also the
// shape the review gate requires of a verdict body.
//
// `author` is the pull request's author login, and it only ever *narrows* what
// this function asks: the exemption skips the four rules a generated body cannot
// satisfy and nothing else. Every other rule stays in `scripts/pr-lint.mjs`,
// where the paths are known, so it applies to a bump exactly as it does to any
// other pull request.
export function checkBody(body, policy, author = '') {
  const text = String(body ?? '')
  const bump = isDependabotBump(text, author)
  const errors = []
  if (!bump && !/^Written-by:\s*\S+/.test(firstLine(text).trim())) {
    errors.push('the PR body must start with "Written-by: <name>"')
  }
  const prose = proseOnly(text)
  if (!bump && !hasRanSection(text)) {
    const heading = ranHeading(text)
    errors.push(
      heading === null
        ? 'the PR body needs a "Ran:" section'
        : `the PR body has a "${heading}" heading; "Ran:" must start a line, not a heading`,
    )
  } else if (!bump && sectionBody(prose, RAN).trim() === '') {
    errors.push('the "Ran:" section is empty; name the command you ran')
  }
  if (!bump && !hasNotRunSection(text)) {
    const heading = notRunHeading(text)
    errors.push(
      heading === null
        ? 'the PR body needs a "Not run:" section'
        : `the PR body has a "${heading}" heading; "Not run:" must start a line, not a heading`,
    )
  } else if (!bump && sectionBody(prose, NOT_RUN).trim() === '') {
    errors.push('the "Not run:" section is empty; name what you did not run')
  }
  const attribution = checkAttribution(text, policy)
  if (attribution !== null) errors.push(attribution)
  return errors
}
