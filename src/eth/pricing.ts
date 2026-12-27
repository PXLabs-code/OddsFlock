// Shared binary AMM. ETH amounts are wei. V3 passes 1_000_000 for micro-pxUSDC.
type Reserves = Readonly<{ yesReserve: bigint; noReserve: bigint }>

export const UNIT = 1_000_000_000_000n
export const SEED = 10_000n * UNIT
const BPS = 10_000n
const MAX_SHARES = 10_000n
const MAX_RESERVE = (1n << 120n) - 1n

function validPool({ yesReserve, noReserve }: Reserves) {
  return yesReserve > 0n && yesReserve <= MAX_RESERVE && noReserve > 0n && noReserve <= MAX_RESERVE
}

function nextPool(
  m: Reserves,
  yes: boolean,
  buy: boolean,
  shares: bigint,
  amount: bigint,
  unit: bigint,
): Reserves {
  const pairs = buy ? amount : -amount
  const units = (buy ? shares : -shares) * unit
  return {
    yesReserve: m.yesReserve + pairs - (yes ? units : 0n),
    noReserve: m.noReserve + pairs - (yes ? 0n : units),
  }
}

/** Executable cost in integer base units. Balances, positions and trading status are checked separately. */
export function curveQuote(
  m: Reserves,
  yes: boolean,
  buy: boolean,
  shares: bigint,
  unit = UNIT,
): bigint | undefined {
  if (unit <= 0n || shares <= 0n || shares > MAX_SHARES || !validPool(m)) return undefined
  const q = shares * unit
  const a = yes ? m.yesReserve : m.noReserve
  const b = yes ? m.noReserve : m.yesReserve
  const k = a * b
  let low: bigint
  let high: bigint
  if (buy) {
    // Smallest cost preserving k. The chosen reserve must stay positive even for deep orders.
    low = q >= a ? q - a + 1n : 1n
    high = q
    while (low < high) {
      const mid = (low + high) / 2n
      if ((a + mid - q) * (b + mid) >= k) high = mid
      else low = mid + 1n
    }
  } else {
    // Largest proceeds preserving k, rounding in favor of the pool as on chain.
    low = 0n
    high = q < b ? q - 1n : b - 1n
    while (low < high) {
      const mid = (low + high + 1n) / 2n
      if ((a + q - mid) * (b - mid) >= k) low = mid
      else high = mid - 1n
    }
    if (low === 0n) return undefined
  }
  // Solidity checks this cap when executing the trade, after its read-only quote.
  return validPool(nextPool(m, yes, buy, shares, low, unit)) ? low : undefined
}

/** YES price in basis points after executing a valid quote against the same reserve snapshot. */
export function afterTradeBps(
  m: Reserves,
  yes: boolean,
  buy: boolean,
  shares: bigint,
  amount: bigint,
  unit = UNIT,
): bigint {
  if (!validPool(m) || shares <= 0n || shares > MAX_SHARES || amount <= 0n || amount > shares * unit) {
    throw new RangeError('Invalid trade')
  }
  const next = nextPool(m, yes, buy, shares, amount, unit)
  if (!validPool(next)) throw new RangeError('Invalid reserves after trade')
  const total = next.yesReserve + next.noReserve
  const bps = (next.noReserve * BPS + total / 2n) / total
  return bps === 0n ? 1n : bps === BPS ? BPS - 1n : bps
}
