function parseIpv4(address: string): number[] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null
  return octets
}

function isBlockedIpv4(address: string): boolean {
  const octets = parseIpv4(address)
  if (octets === null) return false
  const [a, b, c] = octets as [number, number, number, number]
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    // IANA protocol assignments, documentation and benchmarking ranges:
    // 192.0.0.0/24, 192.0.2.0/24, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24.
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    // 192.88.99.0/24 is the deprecated 6to4 relay anycast prefix; refusing it
    // stays on the conservative side of the reserved-range contract.
    (a === 192 && b === 88 && c === 99) ||
    a >= 224
  )
}

function parseIpv6(address: string): number[] | null {
  let value = address.toLowerCase()
  const zone = value.indexOf('%')
  if (zone !== -1) value = value.slice(0, zone)

  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':')
    const ipv4 = parseIpv4(value.slice(lastColon + 1))
    if (ipv4 === null) return null
    const high = ((ipv4[0] ?? 0) << 8) | (ipv4[1] ?? 0)
    const low = ((ipv4[2] ?? 0) << 8) | (ipv4[3] ?? 0)
    value = `${value.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`
  }

  const halves = value.split('::')
  if (halves.length > 2) return null
  const left = halves[0] === '' ? [] : (halves[0] ?? '').split(':')
  const right = halves.length === 2 ? (halves[1] === '' ? [] : (halves[1] ?? '').split(':')) : []
  const groups = [...left, ...right]
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null
  const parsed = groups.map((group) => Number.parseInt(group, 16))
  if (halves.length === 1) return parsed.length === 8 ? parsed : null
  const zeros = 8 - parsed.length
  if (zeros < 1) return null
  return [...parsed.slice(0, left.length), ...Array<number>(zeros).fill(0), ...parsed.slice(left.length)]
}

function ipv4FromGroups(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
}

function mappedIpv4(groups: number[]): string | null {
  if (groups.length !== 8) return null
  if (groups.slice(0, 5).some((group) => group !== 0) || groups[5] !== 0xffff) return null
  return ipv4FromGroups(groups[6] ?? 0, groups[7] ?? 0)
}

export function isBlockedIpAddress(address: string): boolean {
  const text = address.toLowerCase().replace(/^\[|\]$/g, '')
  const ipv4 = parseIpv4(text)
  if (ipv4 !== null) return isBlockedIpv4(text)
  const groups = parseIpv6(text)
  if (groups === null) return false
  const mapped = mappedIpv4(groups)
  if (mapped !== null) return isBlockedIpv4(mapped)
  const first = groups[0] ?? 0
  const second = groups[1] ?? 0
  const third = groups[2] ?? 0
  // #2086: refuse IPv6 forms that embed an IPv4 address when that embedded
  // address is private, loopback or reserved.
  if (first === 0x2002) {
    // 6to4: 2002:<ipv4 high>:<ipv4 low>::/48.
    if (isBlockedIpv4(ipv4FromGroups(second, third))) return true
  }
  if (first === 0x2001 && second === 0) {
    // Teredo (RFC 4380): server IPv4 in groups 2..3; client IPv4 is the last
    // 32 bits bitwise-inverted.
    if (isBlockedIpv4(ipv4FromGroups(third, groups[3] ?? 0))) return true
    const clientHigh = (~(groups[6] ?? 0)) & 0xffff
    const clientLow = (~(groups[7] ?? 0)) & 0xffff
    if (isBlockedIpv4(ipv4FromGroups(clientHigh, clientLow))) return true
  }
  if (first === 0x0064 && second === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    // NAT64: 64:ff9b::/96.
    if (isBlockedIpv4(ipv4FromGroups(groups[6] ?? 0, groups[7] ?? 0))) return true
  }
  if (groups.slice(0, 4).every((group) => group === 0) && groups[4] === 0xffff && groups[5] === 0) {
    // IPv4-translated: ::ffff:0:0/96.
    if (isBlockedIpv4(ipv4FromGroups(groups[6] ?? 0, groups[7] ?? 0))) return true
  }
  if (groups.every((group) => group === 0)) return true
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true
  if (groups.slice(0, 6).every((group) => group === 0)) {
    const compatible = ipv4FromGroups(groups[6] ?? 0, groups[7] ?? 0)
    return isBlockedIpv4(compatible)
  }
  return (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xff00) === 0xff00 ||
    // Documentation (2001:db8::/32), discard-only (100::/64) and
    // benchmarking (2001:2::/48) prefixes are reserved.
    (first === 0x2001 && second === 0x0db8) ||
    (first === 0x0100 && second === 0 && third === 0 && (groups[3] ?? 0) === 0) ||
    (first === 0x2001 && second === 0x0002 && third === 0)
  )
}
