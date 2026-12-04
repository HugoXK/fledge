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
const FENCED = /^[ \t]*```[^\n]*\n[\s\S]*?^[ \t]*```[^\n]*(?=\n|$)/gm
const INLINE = /`[^`\n]*`/g

/**
 * The body without its code spans: a fenced block keeps its newlines (so a line
 * number in a refusal still means something) but loses its text, and an inline
 * span disappears. Both shapes are prose about the grammar, never the grammar —
 * the doc block this change adds is copy-pasteable, and a body that quotes it is
 * documenting the rule, not claiming a bundle.
 */
export function withoutCode(body) {
  return body
    .replace(FENCED, (block) => block.replace(/[^\n]/g, ''))
    .replace(INLINE, '')
}
const CLOSING_LINE = /(^|\n)[ \t]*Fixes\b([^\n]*)/g
const BUNDLE_LINE = /(^|\n)[ \t]*Bundle:[ \t]*([^\n]*)/g
const CARD_IN_TEXT = /#(\d+)\b/g

export const BUNDLE_MAX = 6

/** Every `Fixes` line, its refs in body order, and the refs repeated across lines. */
export function parseClosingRefs(body) {
  const refs = []
  const errors = []
  const seen = new Set()
  for (const match of withoutCode(body).matchAll(CLOSING_LINE)) {
    const value = match[2] ?? ''
    let found = 0
    for (const card of value.matchAll(CARD_IN_TEXT)) {
      const token = card[0]
      if (!REF.test(token)) {
        errors.push(`a "Fixes" ref cannot carry a leading zero: "${token}"`)
        continue
      }
      const number = Number(card[1])
      if (seen.has(number)) {
        errors.push(`"Fixes" names #${String(number)} more than once`)
        continue
      }
      seen.add(number)
      refs.push(number)
      found += 1
    }
    if (found === 0 && value.includes('#')) {
      // A line that opens with the word and carries no `#` is a sentence —
      // "Fixes the flaky test by …" — and refusing it would fail a body that
      // closes nothing at all. Only a claimed ref that does not parse is an error.
      errors.push(`a "Fixes" line names no card: "Fixes${value}"`)
    }
  }
  return { refs, errors, present: refs.length > 0 }
}

/** The one `Bundle:` header, or the errors that make the body's set unreadable. */
export function parseBundle(body) {
  const lines = [...withoutCode(body).matchAll(BUNDLE_LINE)]
  if (lines.length === 0) return { present: false, refs: [], errors: [] }
  const errors = []
  if (lines.length > 1) return { present: true, refs: [], errors: ['exactly one "Bundle:" line is allowed'] }

  const raw = (lines[0][2] ?? '').trim()
  if (raw === '') return { present: true, refs: [], errors: ['"Bundle:" names no card; write Bundle: #1, #2'] }
  if (/\s/.test(raw.replace(/\s*,\s*/g, ','))) {
    return { present: true, refs: [], errors: [`"Bundle:" separates cards with commas: "${raw}"`] }
  }

  const parts = raw.split(',')
  const refs = []
  const seen = new Set()
  for (const part of parts) {
    const token = part.trim()
    if (token === '') {
      errors.push(`"Bundle:" has an empty entry; write the refs separated by single commas: "${raw}"`)
      continue
    }
    if (!REF.test(token)) {
      errors.push(`a "Bundle:" entry must look like #123: "${token}"`)
      continue
    }
    const number = Number(token.slice(1))
    if (seen.has(number)) {
      errors.push(`"Bundle:" names #${String(number)} more than once`)
      continue
    }
    seen.add(number)
    refs.push(number)
  }
  if (errors.length === 0) {
    if (refs.length === 1) errors.push('a one-card bundle is a 1:1 PR — drop the "Bundle:" line')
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
