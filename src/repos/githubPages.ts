// #1748: split out of `github.ts` so that file stays under its recorded size
// ceiling; the walk below is unchanged, moved verbatim with its own notes.

// #1731: GitHub pages both installation lists at 100 and only the `Link` header
// says another page exists, so a one-page read hid the 101st installation from
// the two flows that decide whether a user may connect it. `Link` parsing and
// the page loop live here so both clients follow the same header instead of
// growing two copies of the walk that can drift apart.
//
// #1754: a `Link` target decides where the credential-bearing request goes next,
// so it is accepted only when it stays on the configured API origin. The old
// string-prefix test accepted `https://api.github.com.attacker.example` — the
// token would have been sent to the attacker's host — so the comparison is now
// the parsed `origin`, and a bare path must start with exactly one `/`.
//
// #1759: three answers, not two. "The header names no next page" ends the walk
// and the list is complete; "the header names a page this client refuses" means
// the list was cut short, and reporting it like the first answer is how a
// truncated read became `{"items":[1],"complete":true}` for an attacker header.
export type NextPage =
  | { kind: 'page'; path: string }
  | { kind: 'end' }
  | { kind: 'refused' }

export function nextPage(linkHeader: string | null, apiBase: string): NextPage {
  if (linkHeader === null) return { kind: 'end' }
  let base: URL
  try {
    base = new URL(apiBase)
  } catch {
    return { kind: 'refused' }
  }
  const basePath = base.pathname.replace(/\/$/, '')
  const baseHref = `${base.origin}${basePath}/`
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="([^"]*)"/.exec(part.trim())
    if (match === null) continue
    if (!(match[2] ?? '').split(/\s+/).includes('next')) continue
    const target = match[1] ?? ''
    // `//host/x` is a protocol-relative URL, not a path: resolving it would leave
    // the API origin behind.
    if (target.startsWith('//')) return { kind: 'refused' }
    let url: URL
    try {
      url = new URL(target, baseHref)
    } catch {
      return { kind: 'refused' }
    }
    if (url.origin !== base.origin) return { kind: 'refused' }
    // With an API base that carries a path (`https://ghes.example/api/v3`), a
    // target outside that path is not one of this API's pages.
    if (basePath !== '' && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) return { kind: 'refused' }
    const rest = url.pathname.slice(basePath.length) || '/'
    return { kind: 'page', path: `${rest}${url.search}` }
  }
  return { kind: 'end' }
}

// #1754: the request URL is rebuilt from the configured API base and a path
// that has to be a relative API path — one leading slash, no second authority.
// The value handed to `fetch` is this rebuilt string, never a URL parsed out of
// the response: a `Link` target cannot set the origin, and `..` cannot climb out
// of an API base that carries a path (`https://ghes.example/api/v3`). `null`
// means the path is not one this API serves, and the client must refuse to send
// the token.
export function apiUrlFor(apiBase: string, path: string): string | null {
  if (!path.startsWith('/') || path.startsWith('//')) return null
  const base = apiBase.replace(/\/+$/, '')
  const target = `${base}${path}`
  let resolved: URL
  let root: URL
  try {
    resolved = new URL(target)
    root = new URL(`${base}/`)
  } catch {
    return null
  }
  if (resolved.origin !== root.origin) return null
  const basePath = root.pathname.replace(/\/$/, '')
  if (basePath !== '' && resolved.pathname !== basePath && !resolved.pathname.startsWith(`${basePath}/`)) return null
  return target
}

// #1759: what a finished page means for the walk, in one place. Callers differ
// only in how they refuse a truncated read; none of them may read "a next page
// was refused" as "the list ended".
export type WalkStep =
  | { kind: 'next'; path: string }
  | { kind: 'end' }
  | { kind: 'truncated'; reason: 'refused' | 'cap' }

export function walkStep(linkHeader: string | null, apiBase: string, pagesRead: number, maxPages: number): WalkStep {
  const step = nextPage(linkHeader, apiBase)
  if (step.kind === 'refused') return { kind: 'truncated', reason: 'refused' }
  if (step.kind === 'end') return { kind: 'end' }
  return pagesRead >= maxPages ? { kind: 'truncated', reason: 'cap' } : { kind: 'next', path: step.path }
}

// #1753: the walk is bounded. A `Link` that always names another page — an
// enterprise API that ignores `page`, a proxy that rewrites the header, a cache
// serving the same response — used to make this loop unbounded, and every round
// appended the same page again. Ten pages matches the merge-input cap; reaching
// it is reported as `complete: false`, never as the end of the list, so a caller
// that needs the whole set refuses instead of answering from ten pages.
//
// A page this walk cannot map is the fetcher's own throw (#1756), not an empty
// page: `items: null` here only means the caller passed nothing to append, and
// every client refuses a page that is not the array before it returns one.
export const COLLECT_PAGES_CAP = 10

export interface CollectResult<T> {
  items: T[]
  complete: boolean
  // #1759: `complete: false` either way, but the caller names the actual
  // reason — a spent cap after ten pages reads differently from a header that
  // pointed outside the API origin on page one.
  refusedNext: boolean
}

export async function collectPages<T>(
  firstPath: string,
  apiBase: string,
  fetchPage: (path: string) => Promise<{ items: T[] | null; link: string | null }>,
  maxPages = COLLECT_PAGES_CAP,
): Promise<CollectResult<T>> {
  const items: T[] = []
  let path: string | null = firstPath
  let pages = 0
  while (path !== null) {
    const page = await fetchPage(path)
    pages += 1
    if (Array.isArray(page.items)) items.push(...page.items)
    const step = walkStep(page.link, apiBase, pages, maxPages)
    if (step.kind !== 'next') return { items, complete: step.kind === 'end', refusedNext: step.kind === 'truncated' && step.reason === 'refused' }
    path = step.path
  }
  return { items, complete: true, refusedNext: false }
}
