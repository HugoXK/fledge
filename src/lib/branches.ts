const FORBIDDEN = /[~^:?*[\\]/
const SEGMENT_OK = /^[A-Za-z0-9._-]+$/

export function isValidBranchName(value: string): boolean {
  // #1822: git refuses the pseudo-ref `HEAD` as a branch name, and it forbids
  // a `.lock` component anywhere in the name, not only in the last one.
  if (value === '' || value.length > 255 || value === 'HEAD') return false
  if (value.startsWith('/') || value.endsWith('/') || value.startsWith('-') || value.endsWith('.')) return false
  if (value.includes('..') || value.includes('@{') || value.includes('//')) return false
  if (FORBIDDEN.test(value)) return false
  if ([...value].some((ch) => ch.charCodeAt(0) <= 32 || ch.charCodeAt(0) === 127)) return false
  return value.split('/').every((segment) => segment !== '' && !segment.startsWith('.') && !segment.endsWith('.lock') && SEGMENT_OK.test(segment))
}
