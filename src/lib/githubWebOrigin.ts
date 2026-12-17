export function githubWebOrigin(apiBase: string): string {
  try {
    const url = new URL(apiBase)
    if (!/^https?:$/.test(url.protocol) || url.host === '') return 'https://github.com'
    const host = url.host.startsWith('api.') ? url.host.slice(4) : url.host
    return host === '' ? 'https://github.com' : `${url.protocol}//${host}`
  } catch { return 'https://github.com' }
}
