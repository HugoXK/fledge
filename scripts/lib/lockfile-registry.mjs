// #1524: every tarball a clean install fetches must come from the registry the
// project names, and every entry that names a tarball must carry the hash that
// makes the fetch verifiable. One mirror entry is one third-party host in the
// path of every `npm ci` and one second publisher for a dependency set that
// already has one.
//
// The checker reads the lockfile as data and owns no I/O, so its own tests can
// feed it fixtures instead of proving whatever the repository happens to hold.
// `scripts/lockfile-registry.mjs` is the CLI around it; `#640` puts that CLI in
// the base tree so a pull request cannot widen the allowlist it is judged by.

/** The hosts a resolved tarball may name. A second host is a change to this list. */
export const ALLOWED_HOSTS = ['registry.npmjs.org']

/** The only lockfile format this gate reads: v3, the one npm 9+ writes. */
export const SUPPORTED_LOCKFILE_VERSION = 3

function hostOf(resolved) {
  try {
    return new URL(resolved).host
  } catch {
    return null
  }
}

/**
 * Check one parsed lockfile.
 *
 * - an entry whose `resolved` host is not on the allowlist is a finding;
 * - an entry that names a `resolved` tarball but carries no `integrity` is a
 *   finding, because `npm ci` would fetch bytes it cannot verify;
 * - an entry with no `resolved` is skipped, not failed: the root `""` entry is
 *   exactly that shape today;
 * - a workspace `link: true` entry is skipped and named by the caller, because
 *   it installs from the tree rather than from a registry.
 */
export function checkLockfile(lock) {
  const findings = []
  const skippedLinks = []
  let resolvedCount = 0

  const packages = lock && typeof lock === 'object' ? lock.packages : undefined
  if (!packages || typeof packages !== 'object' || Array.isArray(packages)) {
    return { findings: [{ entry: '<packages>', problem: 'missing-packages' }], skippedLinks, resolvedCount }
  }

  for (const [entry, meta] of Object.entries(packages)) {
    if (!meta || typeof meta !== 'object') {
      findings.push({ entry, problem: 'unreadable-entry' })
      continue
    }
    if (meta.link === true) {
      skippedLinks.push(entry)
      continue
    }
    const resolved = meta.resolved
    if (typeof resolved !== 'string' || resolved === '') continue
    resolvedCount += 1
    if (typeof meta.integrity !== 'string' || meta.integrity === '') {
      findings.push({ entry, problem: 'missing-integrity' })
    }
    const host = hostOf(resolved)
    if (host === null) {
      findings.push({ entry, host: null, problem: 'unparsable-resolved' })
    } else if (!ALLOWED_HOSTS.includes(host)) {
      findings.push({ entry, host, problem: 'off-allowlist-host' })
    }
  }

  return { findings, skippedLinks, resolvedCount }
}

/** The lockfileVersion problem, or `null` when the file is the format this reads. */
export function versionProblem(lock) {
  const version = lock && typeof lock === 'object' ? lock.lockfileVersion : undefined
  if (version === SUPPORTED_LOCKFILE_VERSION) return null
  return `lockfileVersion ${String(version)} is not ${SUPPORTED_LOCKFILE_VERSION}; this gate reads only the format npm 9+ writes, and a silent skip would leave a future format unread`
}

/** One line per finding; the caller decides how to print it. */
export function describeFinding(finding) {
  switch (finding.problem) {
    case 'off-allowlist-host':
      return `${finding.entry}: resolved host ${String(finding.host)} is not on the allowlist (${ALLOWED_HOSTS.join(', ')})`
    case 'missing-integrity':
      return `${finding.entry}: names a tarball but carries no integrity, so a clean install would fetch bytes it cannot verify`
    case 'unparsable-resolved':
      return `${finding.entry}: resolved value is not a URL this gate can read`
    case 'unreadable-entry':
      return `${finding.entry}: package entry is not an object`
    case 'missing-packages':
      return 'the lockfile has no `packages` mapping; this gate reads lockfileVersion 3 only'
    default:
      return `${finding.entry}: ${finding.problem}`
  }
}
