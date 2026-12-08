// #1748: split out of `github.ts` so that file stays under its recorded size
// ceiling; the walk below is unchanged, moved verbatim with its own notes.

// #1731: GitHub pages both installation lists at 100 and only the `Link` header
// says another page exists, so a one-page read hid the 101st installation from
// the two flows that decide whether a user may connect it. `Link` parsing and
// the page loop live here so both clients follow the same header instead of
// growing two copies of the walk that can drift apart.
export function nextPagePath(linkHeader: string | null, apiBase: string): string | null {
  if (linkHeader === null) return null
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="([^"]*)"/.exec(part.trim())
    if (match === null) continue
    if (!(match[2] ?? '').split(/\s+/).includes('next')) continue
    const url = match[1] ?? ''
    const base = apiBase.replace(/\/$/, '')
    if (url.startsWith(base)) return url.slice(base.length)
    try {
      const parsed = new URL(url)
      return `${parsed.pathname}${parsed.search}`
    } catch {
      return url.startsWith('/') ? url : null
    }
  }
  return null
}

export async function collectPages<T>(
  firstPath: string,
  apiBase: string,
  fetchPage: (path: string) => Promise<{ items: T[] | null; link: string | null }>,
): Promise<T[]> {
  const items: T[] = []
  let path: string | null = firstPath
  while (path !== null) {
    const page = await fetchPage(path)
    if (Array.isArray(page.items)) items.push(...page.items)
    path = nextPagePath(page.link, apiBase)
  }
  return items
}
