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
export function nextPagePath(linkHeader: string | null, apiBase: string): string | null {
  if (linkHeader === null) return null
  let base: URL
  try {
    base = new URL(apiBase)
  } catch {
    return null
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
    if (target.startsWith('//')) return null
    let url: URL
    try {
      url = new URL(target, baseHref)
    } catch {
      return null
    }
    if (url.origin !== base.origin) return null
    // With an API base that carries a path (`https://ghes.example/api/v3`), a
    // target outside that path is not one of this API's pages.
    if (basePath !== '' && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) return null
    const rest = url.pathname.slice(basePath.length) || '/'
    return `${rest}${url.search}`
  }
  return null
}

// #1754: the request URL is built against the API base, not by string
// concatenation, so a path taken from a `Link` header cannot change the origin
// the token is sent to, `..` cannot climb out of the base, and an API base that
// carries a path (`https://ghes.example/api/v3`) keeps it. `null` means the path
// resolved off the base origin and the client must refuse to send the token.
export function apiUrlFor(apiBase: string, path: string): string | null {
  const base = new URL(apiBase.endsWith('/') ? apiBase : `${apiBase}/`)
  const resolved = new URL(path.replace(/^\/+/, ''), base)
  return resolved.origin === base.origin ? resolved.toString() : null
}

// #1753: the walk is bounded. A `Link` that always names another page — an
// enterprise API that ignores `page`, a proxy that rewrites the header, a cache
// serving the same response — used to make this loop unbounded, and every round
// appended the same page again. Ten pages matches the merge-input cap; reaching
// it is reported as `complete: false`, never as the end of the list, so a caller
// cannot answer from a short read.
export const COLLECT_PAGES_CAP = 10

export async function collectPages<T>(
  firstPath: string,
  apiBase: string,
  fetchPage: (path: string) => Promise<{ items: T[] | null; link: string | null }>,
  maxPages = COLLECT_PAGES_CAP,
): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = []
  let path: string | null = firstPath
  let pages = 0
  while (path !== null) {
    const page = await fetchPage(path)
    pages += 1
    if (Array.isArray(page.items)) items.push(...page.items)
    path = nextPagePath(page.link, apiBase)
    if (path !== null && pages >= maxPages) return { items, complete: false }
  }
  return { items, complete: true }
}
