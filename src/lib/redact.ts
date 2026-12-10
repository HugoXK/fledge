// #694: an account identifier is not a secret, so `redact()` leaves it alone — a
// job row, the inbox and the job page keep the real address because that is where
// an operator acts on it. These two helpers exist for the surfaces that must not
// carry it: the log sink and the session/list pages. One function per shape, so a
// page and a log line cannot drift onto different masks.
import { redactText, usableLiterals } from '../../scripts/lib/redact-shapes.mjs'

export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@')
  if (at <= 0) return '***'
  const local = email.slice(0, at)
  const domain = email.slice(at + 1)
  return `${local.slice(0, 1)}***@${domain}`
}

// #356: a session row is recognisable without handing out the address. The last
// IPv4 octet and everything past the second IPv6 group are dropped, so a user can
// tell their own sessions apart but the page never carries a full address.
//
// A connection over IPv4 on a dual-stack listener reaches Node as an IPv4-mapped
// IPv6 address, so the dotted quad is masked as the IPv4 address it is: read as
// an IPv6 group it stayed whole, and both surfaces this helper serves — the
// session list and the log sink — carried the address the mask exists to drop.
const IPV4_MAPPED_TAIL = /:(\d{1,3}(?:\.\d{1,3}){3})$/

export function maskIp(ip: string | null): string {
  if (ip === null || ip === '') return '—'
  const mapped = IPV4_MAPPED_TAIL.exec(ip)
  if (mapped !== null) return `${ip.slice(0, mapped.index + 1)}${maskIp(mapped[1]!)}`
  if (ip.includes(':')) {
    const groups = ip.split(':').filter((group) => group !== '')
    return `${groups.slice(0, 2).join(':')}::`
  }
  const parts = ip.split('.')
  return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.0` : ip
}

// Configured secrets (an SMTP password, a model key) have no shape a pattern can
// recognise, so the config registers its literal values here. The set is
// replaced per call, not appended: tests call loadConfig() repeatedly, and
// appending would leak every earlier config's secrets into later assertions.
let registeredSecrets: string[] = []

export function registerRedactionSecrets(values: readonly string[]): void {
  // The `>= 8` floor and the longest-first order live in the shared module, so the
  // bridge and the app cannot disagree about what a literal is.
  registeredSecrets = usableLiterals(values)
}

// #1525: the shapes and the PEM walker live in `scripts/lib/redact-shapes.mjs`,
// because the FlyBot bridge is a second sink and had drifted onto its own
// four-pattern copy. This module keeps the product surface and the literal
// registry; the recogniser itself has one implementation.
export function redact(value: string): string {
  return redactText(value, registeredSecrets)
}
