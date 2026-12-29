// The wire format is canonical integer strings. One USD or share is 10^6
// atoms. Never round an input to make a reconciliation pass.
export const SCALE = 1_000_000n
export const MAX_UINT256 = (1n << 256n) - 1n
export function requireFact(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}
export function atoms(raw: string, signed = true): bigint {
  requireFact(typeof raw === 'string' && /^(0|-?[1-9]\d{0,77})$/.test(raw), 'INVALID_ATOMS')
  const n = BigInt(raw)
  requireFact(n <= MAX_UINT256 && n >= (signed ? -MAX_UINT256 : 0n), 'OUT_OF_RANGE')
  return n
}

export function decimal(raw: string): bigint {
  requireFact(typeof raw === 'string' && raw.length <= 100, 'INVALID_DECIMAL')
  const parts = /^(-?)(0|[1-9]\d*)(?:\.(\d{1,6})0*)?$/.exec(raw)
  requireFact(parts, 'INVALID_DECIMAL')
  const n = BigInt(parts[2]) * SCALE + BigInt((parts[3] ?? '').padEnd(6, '0'))
  requireFact(n <= MAX_UINT256, 'OUT_OF_RANGE')
  return parts[1] ? -n : n
}

export const abs = (x: bigint) => (x < 0n ? -x : x)
export const min = (x: bigint, y: bigint) => (x < y ? x : y)
export const max = (x: bigint, y: bigint) => (x > y ? x : y)
export function fixed(n: bigint) {
  const v = abs(n)
  return (n < 0n ? '-' : '') + v / SCALE + '.' + (v % SCALE).toString().padStart(6, '0')
}
export function integer(n: number, minimum = 0) {
  requireFact(Number.isSafeInteger(n) && n >= minimum, 'INVALID_INTEGER')
  return n
}
export function address(v: string) {
  requireFact(typeof v === 'string' && /^0x[0-9a-f]{40}$/.test(v), 'INVALID_ADDRESS')
  return v
}
export function hash(v: string) {
  requireFact(typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v), 'INVALID_HASH')
  return v
}
export const canonical = (v: unknown): string =>
  JSON.stringify(v, (_, value) => {
    if (typeof value === 'bigint') return value.toString()
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, value[k]]),
      )
    }
    return value
  })

export type Bounds = { low: bigint | null; high: bigint | null }
export const exact = (n: bigint): Bounds => ({ low: n, high: n })
export const unknown = (): Bounds => ({ low: null, high: null })
export const point = (b: Bounds) => (b.low !== null && b.low === b.high ? b.low : null)
export const plus = (a: Bounds, b: Bounds): Bounds => ({
  low: a.low === null || b.low === null ? null : a.low + b.low,
  high: a.high === null || b.high === null ? null : a.high + b.high,
})
export const subtract = (a: Bounds, b: Bounds): Bounds => ({
  low: a.low === null || b.high === null ? null : a.low - b.high,
  high: a.high === null || b.low === null ? null : a.high - b.low,
})
export function add(map: Map<string, bigint>, key: string, delta: bigint) {
  map.set(key, (map.get(key) ?? 0n) + delta)
}
export function differences(a: Map<string, bigint>, b: Map<string, bigint>) {
  return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap((asset) => {
    const expected = a.get(asset) ?? 0n
    const observed = b.get(asset) ?? 0n
    return expected === observed ? [] : [{ asset, expected, observed, difference: observed - expected }]
  })
}
