// The `Bundle:` grammar and the closing-reference set, as one pure parser.
//
// `pr-lint` used to read the first `Fixes #N` it found and accept the body on that
// one match, so `Fixes #1, #2` closed two cards while the gate saw one and the
// body named neither bundle. Both readings live here now: a set of closing refs
// (what GitHub will close) and the optional `Bundle:` header (what the pull
// request claims to close together). Nothing here touches the network; the
// per-card verdict and the cross-PR inventory are the caller's work.

/** A ref is `#` and digits with no leading zero, so one card has one spelling. */
const REF = /^#([1-9]\d*)$/
// #1768: GitHub closes a card on `Fixes`, `Closes` and `Resolves`, in any case.
// Reading only `Fixes` meant a body like `Fixes #1\nCloses #2` passed the gate as
// one card while the merge closed two — the second close was unpoliced.
// #1794: GitHub also closes on the singular and the past tense, nine forms in all
// (`close`/`closed`/`closes`, `fix`/`fixed`/`fixes`, `resolve`/`resolved`/`resolves`).
// Reading three of them meant `Fixes #1\nFix #2` still tied one card to the gate
// while the merge closed two.
const CLOSING_LINE = /(^|\n)[ \t]*(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b([^\n]*)/gi
// #1787: the header follows the closing keyword's case rule. `Bundle:` matched
// case-sensitively while `Fixes` did not, so a body written `bundle: #1, #2` was
// read as having no header at all: the gate refused it for a line that was right
// there, and the per-card PASS/area/uniqueness checks never ran. The spelling is
// captured so a refusal quotes the word the author typed.
const BUNDLE_LINE = /(^|\n)[ \t]*(bundle):[ \t]*([^\n]*)/gi
const CARD_IN_TEXT = /#(\d+)\b/g
const FENCED = /^ {0,3}(?:```|~~~)[^\n]*\n[\s\S]*?^ {0,3}(?:```|~~~)[^\n]*$/gm
const INDENTED = /^(?: {4}|\t).*$/gm
const INLINE_CODE = /`[^`\n]*`/g

/**
 * The body without code. A doc block that quotes the grammar — including the
 * `Bundle:` example this repository teaches — is not a claim, and neither is a
 * sentence that opens with the word `Fixes` in prose. Parsing the prose keeps
 * the gate additive: it reacts to the grammar, not to English.
 */
function proseOnly(body) {
  return body.replace(FENCED, '').replace(INDENTED, '').replace(INLINE_CODE, '')
}

export const BUNDLE_MAX = 6

/** Every `Fixes` line, its refs in body order, and the refs repeated across lines. */
export function parseClosingRefs(body) {
  const refs = []
  const errors = []
  const seen = new Set()
  for (const match of proseOnly(body).matchAll(CLOSING_LINE)) {
    // The keyword as the body wrote it, so a refusal quotes the line the author
    // typed instead of a generic `Fixes` (#1768).
    const keyword = match[2] ?? 'Fixes'
    const value = match[3] ?? ''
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
  const lines = [...proseOnly(body).matchAll(BUNDLE_LINE)]

  if (lines.length === 0) return { present: false, refs: [], errors: [] }
  const errors = []
  // #1787: the word as the body wrote it, so a refusal quotes the header the
  // author typed instead of a capitalised one they may not have written. Two
  // headers in different spellings are still two headers and still refused.
  const spelled = lines[0][2] ?? 'Bundle'
  if (lines.length > 1) return { present: true, refs: [], errors: [`exactly one "${spelled}:" line is allowed`] }

  const raw = (lines[0][3] ?? '').trim()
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
