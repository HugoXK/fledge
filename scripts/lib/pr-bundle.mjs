// The `Bundle:` grammar and the closing-reference set, as one pure parser.
//
// `pr-lint` used to read the first `Fixes #N` it found and accept the body on that
// one match, so `Fixes #1, #2` closed two cards while the gate saw one and the
// body named neither bundle. Both readings live here now: a set of closing refs
// (what GitHub will close) and the optional `Bundle:` header (what the pull
// request claims to close together). Nothing here touches the network; the
// per-card verdict and the cross-PR inventory are the caller's work.

// #1793: one body, one fence reader. `scripts/lib/pr-body.mjs` owns the
// CommonMark scan (`unfenced`, container prefixes, unterminated fences), so a
// quoted grammar block is code here exactly where it is code for `Ran:`.
import { proseOnly } from './pr-body.mjs'

/** A ref is `#` and digits with no leading zero, so one card has one spelling. */
const REF = /^#([1-9]\d*)$/
// #1850: a header renders as bold when the author wraps it, so one emphasis pair
// (`**`, `__`, `*` or `_`) may open a line before the keyword, and the colon may
// sit on either side of its closing marker. The decided grammar is "at most one
// emphasis pair, then the keyword" — not "strip every asterisk", which would
// turn a bolded sentence into a claim. The keyword is captured on its own so a
// refusal quotes the word the author wrote (#1787).
const EMPHASIS_MARK = /^(\*\*|__|\*|_)/
const LABEL_COLON = /^[ \t]*[:：][ \t]*/
// #1768/#1794: GitHub closes a card on all nine inflections of close, fix and
// resolve, in any case. Reading only the three plural forms meant a body like
// `Fixes #1\nFix #2` passed the gate as one card while the merge closed two —
// the second close was unpoliced.
const CLOSING_KEYWORD = /^(fix(?:es|ed)?|close[sd]?|resolve[sd]?)\b/i
// #1787: the header follows the closing keyword's case rule. `Bundle:` matched
// case-sensitively while `Fixes` did not, so a body written `bundle: #1, #2` was
// read as having no header at all: the gate refused it for a line that was right
// there, and the per-card PASS/area/uniqueness checks never ran.
const BUNDLE_KEYWORD = /^(bundle)\b/i
const CARD_IN_TEXT = /#(\d+)\b/g

/**
 * One label that opens a line: `Fixes:`, `Fixes #1`, `**Fixes:**`, `_Fixes:_`.
 * Returns the keyword as written and the rest of the line, or null when the line
 * does not open with that keyword.
 *
 * The colon is part of the bundle grammar, not of the closing grammar: `Fixes #1`
 * is a claim without one, while `Bundle #1` was never a header (the #1787 line
 * required `bundle:`). It is enforced in both emphasis branches, so `**Bundle:**
 * #1` and `**Bundle** #1` answer exactly like `Bundle: #1` and `Bundle #1`.
 */
function readAnchor(line, keyword, requireColon = false) {
  let rest = line.replace(/^[ \t]*/, '')
  const mark = EMPHASIS_MARK.exec(rest)?.[1] ?? null
  if (mark !== null) rest = rest.slice(mark.length)
  const word = keyword.exec(rest)
  if (word === null) return null
  rest = rest.slice(word[0].length)
  let colon = false
  if (mark !== null) {
    if (rest.startsWith(mark)) rest = rest.slice(mark.length)
    const label = LABEL_COLON.exec(rest)
    if (label !== null) {
      rest = rest.slice(label[0].length)
      colon = true
    }
    if (rest.startsWith(mark)) rest = rest.slice(mark.length)
    // A claim may close its emphasis at the end of the line instead.
    const trimmed = rest.trimEnd()
    if (trimmed.endsWith(mark)) rest = trimmed.slice(0, -mark.length)
  } else {
    const label = LABEL_COLON.exec(rest)
    if (label !== null) {
      rest = rest.slice(label[0].length)
      colon = true
    }
  }
  if (requireColon && !colon) return null
  return { spelled: word[1], value: rest }
}

export const BUNDLE_MAX = 6

/** Every `Fixes` line, its refs in body order, and the refs repeated across lines. */
export function parseClosingRefs(body) {
  const refs = []
  const errors = []
  const seen = new Set()
  for (const line of proseOnly(body).split('\n')) {
    const anchor = readAnchor(line, CLOSING_KEYWORD)
    if (anchor === null) continue
    // The keyword as the body wrote it, so a refusal quotes the line the author
    // typed instead of a generic `Fixes` (#1768).
    const keyword = anchor.spelled
    const value = anchor.value
    let found = 0
    for (const card of value.matchAll(CARD_IN_TEXT)) {
      const token = card[0]
      if (!REF.test(token)) {
        errors.push(`a "${keyword}" ref cannot carry a leading zero: "${token}"`)
        continue
      }
      const number = Number(card[1])
      if (seen.has(number)) {
        errors.push(`"${keyword}" names #${String(number)} more than once`)
        continue
      }
      seen.add(number)
      refs.push(number)
      found += 1
    }
    // A line with no `#` is prose ("Fixes the flaky test by …"), not a claim.
    // One with a `#` but no readable card is a malformed claim and is refused.
    if (found === 0 && value.includes('#')) {
      errors.push(`a "${keyword}" line names no card: "${keyword}${value}"`)
    }
  }
  return { refs, errors, present: refs.length > 0 }
}

/** The one `Bundle:` header, or the errors that make the body's set unreadable. */
export function parseBundle(body) {
  const found = []
  for (const line of proseOnly(body).split('\n')) {
    const anchor = readAnchor(line, BUNDLE_KEYWORD, true)
    if (anchor !== null) found.push(anchor)
  }

  if (found.length === 0) return { present: false, refs: [], errors: [] }
  const errors = []
  // #1787: the word as the body wrote it, so a refusal quotes the header the
  // author typed instead of a capitalised one they may not have written. Two
  // headers in different spellings are still two headers and still refused.
  const spelled = found[0].spelled
  if (found.length > 1) return { present: true, refs: [], errors: [`exactly one "${spelled}:" line is allowed`] }

  const raw = found[0].value.trim()
  if (raw === '') return { present: true, refs: [], errors: [`"${spelled}:" names no card; write ${spelled}: #1, #2`] }
  if (/\s/.test(raw.replace(/\s*,\s*/g, ','))) {
    return { present: true, refs: [], errors: [`"${spelled}:" separates cards with commas: "${raw}"`] }
  }

  const parts = raw.split(',')
  const refs = []
  const seen = new Set()
  for (const part of parts) {
    const token = part.trim()
    if (token === '') {
      errors.push(`"${spelled}:" has an empty entry; write the refs separated by single commas: "${raw}"`)
      continue
    }
    if (!REF.test(token)) {
      errors.push(`a "${spelled}:" entry must look like #123: "${token}"`)
      continue
    }
    const number = Number(token.slice(1))
    if (seen.has(number)) {
      errors.push(`"${spelled}:" names #${String(number)} more than once`)
      continue
    }
    seen.add(number)
    refs.push(number)
  }
  if (errors.length === 0) {
    if (refs.length === 1) errors.push(`a one-card bundle is a 1:1 PR — drop the "${spelled}:" line`)
    if (refs.length > BUNDLE_MAX) errors.push(`a bundle closes at most ${String(BUNDLE_MAX)} cards; this one names ${String(refs.length)}`)
  }
  return { present: true, refs, errors }
}

/** The refs that are in one set and not the other, as the sentence a body needs. */
export function bundleMismatch(bundleRefs, closingRefs) {
  const bundle = new Set(bundleRefs)
  const closing = new Set(closingRefs)
  const onlyBundle = bundleRefs.filter((ref) => !closing.has(ref))
  const onlyClosing = closingRefs.filter((ref) => !bundle.has(ref))
  if (onlyBundle.length === 0 && onlyClosing.length === 0) return null
  const parts = []
  if (onlyBundle.length > 0) parts.push(`only in "Bundle:": ${onlyBundle.map((ref) => `#${String(ref)}`).join(', ')}`)
  if (onlyClosing.length > 0) parts.push(`only in "Fixes": ${onlyClosing.map((ref) => `#${String(ref)}`).join(', ')}`)
  return `the "Bundle:" set and the "Fixes" set differ — ${parts.join('; ')}`
}
