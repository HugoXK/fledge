import { isIP } from 'node:net'

interface Bucket {
  count: number
  resetAt: number
}

// One bucket for every address that cannot be parsed. Deriving a key from the
// malformed text would mint a bucket per spelling, which is an oracle for
// anyone who can influence request.ip.
export const OPAQUE_ADDRESS_KEY = 'unparseable-address'

function ipv6Groups(ip: string): string[] {
  const parts = ip.toLowerCase().split('::')
  const normalize = (segment: string): string[] => {
    if (segment === '') return []
    const groups: string[] = []
    for (const token of segment.split(':')) {
      if (token.includes('.')) {
        // A valid IPv6 address may embed a dotted IPv4 tail; it occupies the
        // last two groups (for example ::ffff:203.0.113.9 is 0:0:0:0:0:ffff:cb00:7109).
        const octets = token.split('.').map(Number)
        const high = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0)
        const low = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)
        groups.push(high.toString(16).replace(/^0+(?=.)/, ''), low.toString(16).replace(/^0+(?=.)/, ''))
      } else {
        groups.push(token.replace(/^0+(?=.)/, ''))
      }
    }
    return groups
  }
  const head = normalize(parts[0] ?? '')
  const tail = parts.length > 1 ? normalize(parts[1] ?? '') : []
  // Floored as well as guarded by the isIP call below, so no caller can hand
  // this a group count that indexes out of range.
  const zeros = parts.length > 1 ? Math.max(0, 8 - head.length - tail.length) : 0
  return [...head, ...Array<string>(zeros).fill('0'), ...tail]
}

// A bucket has to be keyed on an identity the client cannot mint per request.
// IPv4 is exact. IPv6 keeps only its /64 prefix, because one client commonly
// controls a whole /64, so the low 64 bits are free to rotate and a per-address
// key is worth nothing. Anything that is not an address collapses onto one key:
// a trusted hop can forward a malformed value verbatim, and a per-spelling key
// would let that value mint buckets (and answer 500 for more than eight groups).
export function rateLimitKey(request: { ip: string }): string {
  const ip = request.ip.replace(/%.*$/, '')
  const version = isIP(ip)
  if (version === 4) return ip
  if (version === 0) return OPAQUE_ADDRESS_KEY
  const groups = ipv6Groups(ip)
  // #2118: ::ffff:0:0/96 names an IPv4 client whatever its spelling (dotted,
  // hexadecimal, expanded or mixed case). Folding every valid mapped address to
  // the canonical dotted IPv4 key keeps one client in one bucket and keeps two
  // mapped clients from sharing the /64 bucket. Validity is already decided by
  // isIP above, so an invalid mapped spelling stays on OPAQUE_ADDRESS_KEY.
  if (groups.slice(0, 5).every((group) => group === '0') && groups[5] === 'ffff') {
    const high = Number.parseInt(groups[6] ?? '0', 16)
    const low = Number.parseInt(groups[7] ?? '0', 16)
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
  }
  return `${groups.slice(0, 4).join(':')}::/64`
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>()

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  take(key: string): boolean {
    const now = Date.now()
    const bucket = this.buckets.get(key)
    if (bucket === undefined || bucket.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs })
      return true
    }
    if (bucket.count >= this.limit) return false
    bucket.count += 1
    return true
  }

  // #464: a 429 can say when the bucket refills without the map leaving this
  // class. A take() that just refused necessarily found a live bucket, so this
  // lookup is not a second admission decision.
  resetAt(key: string): number | null {
    return this.buckets.get(key)?.resetAt ?? null
  }

  sweep(): void {
    const now = Date.now()
    for (const [key, bucket] of this.buckets) if (bucket.resetAt <= now) this.buckets.delete(key)
  }
}

// #708: the classes a mutating route can name. One budget per class, read once
// from config, so a limit is tightened by an env change rather than by editing a
// handler. A route also names its own bucket, so two routes in the same class
// never share a counter and a busy page cannot spend another page's budget.
export type RateLimitClass = 'login' | 'destructive' | 'expensive'

export interface RateLimitBudget {
  max: number
  windowMs: number
}

export type RateLimitBudgets = Record<RateLimitClass, RateLimitBudget>

// The windows the routes carried before #708. `login` is the sign-in budget the
// auth routes already had; `destructive` is the 60-a-minute window
// `destructiveLimit` already gave the eight privileged routes; `expensive` is
// the same window for routes that start or stop work. Keeping the two classes
// separate means the expensive budget can be loosened without moving the
// destructive one.
export const DEFAULT_RATE_LIMIT_BUDGETS: RateLimitBudgets = {
  login: { max: 30, windowMs: 60_000 },
  destructive: { max: 60, windowMs: 60_000 },
  expensive: { max: 60, windowMs: 60_000 },
}

// One `RateLimiter` per class. Callers pass the bucket key themselves because a
// few routes key on the user rather than on the client address (recent-auth
// re-checks of the same account belong in one bucket).
export class RouteLimiters {
  private readonly limiters: Record<RateLimitClass, RateLimiter>

  constructor(budgets: RateLimitBudgets) {
    this.limiters = {
      login: new RateLimiter(budgets.login.max, budgets.login.windowMs),
      destructive: new RateLimiter(budgets.destructive.max, budgets.destructive.windowMs),
      expensive: new RateLimiter(budgets.expensive.max, budgets.expensive.windowMs),
    }
  }

  take(className: RateLimitClass, key: string): boolean {
    return this.limiters[className].take(key)
  }

  sweep(): void {
    for (const limiter of Object.values(this.limiters)) limiter.sweep()
  }
}

