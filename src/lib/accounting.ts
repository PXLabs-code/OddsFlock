export function ensure(ok: unknown): asserts ok {
  if (!ok) throw Error('INCONSISTENT_PAPER_DATA')
}

export function safe(n: number | bigint): number {
  const value = Number(n)
  ensure(Number.isSafeInteger(value))
  return value
}

export function mulFloor(a: number, b: number, divisor: number) {
  ensure(a >= 0 && b >= 0 && divisor > 0)
  return safe((BigInt(a) * BigInt(b)) / BigInt(divisor))
}
