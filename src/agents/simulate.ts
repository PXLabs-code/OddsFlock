import { afterTradeBps, curveQuote, UNIT, SEED } from '../eth/pricing'

export type SimulationOrder = {
  action: 'buy' | 'sell'
  side: 'YES' | 'NO'
  shares: number
}

type Trade = SimulationOrder & {
  amountWei: string
  netCostWei: string
  yesShares: number
  noShares: number
  yesBps: number
}

// Stateless scenario. No account, credit, or live orders are created.
function order(value: unknown): SimulationOrder {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 3 ||
    !Object.hasOwn(value, 'action') ||
    !Object.hasOwn(value, 'side') ||
    !Object.hasOwn(value, 'shares')
  )
    throw Error('INVALID_ORDER')
  const { action, side, shares } = value as Record<string, unknown>
  if (
    (action !== 'buy' && action !== 'sell') ||
    (side !== 'YES' && side !== 'NO') ||
    typeof shares !== 'number' ||
    !Number.isInteger(shares) ||
    shares < 1 ||
    shares > 10_000
  )
    throw Error('INVALID_ORDER')
  return { action, side, shares }
}

/** One isolated test round per call. All arithmetic uses whole shares and integer wei. */
export function simulate(orders: unknown) {
  if (!Array.isArray(orders) || orders.length < 1 || orders.length > 24) throw Error('INVALID_ORDER')
  let netCost = 0n
  let yesShares = 0n
  let noShares = 0n
  let yesBps = 5000n
  const trades: Trade[] = []
  for (const value of orders) {
    const entry = order(value)
    const buy = entry.action === 'buy'
    const yes = entry.side === 'YES'
    const size = BigInt(entry.shares)
    if (!buy && size > (yes ? yesShares : noShares)) throw Error('INSUFFICIENT_SHARES')

    // Each net wei spent creates a matching pair. The trader's open shares sit outside
    // the pool, so the ledger completely determines both reserves.
    const pairs = SEED + netCost
    const pool = { yesReserve: pairs - yesShares * UNIT, noReserve: pairs - noShares * UNIT }
    const amount = curveQuote(pool, yes, buy, size)
    if (amount === undefined) throw Error('NO_QUOTE')
    yesBps = afterTradeBps(pool, yes, buy, size, amount)
    netCost += buy ? amount : -amount
    if (yes) yesShares += buy ? size : -size
    else noShares += buy ? size : -size
    trades.push({
      ...entry,
      amountWei: String(amount),
      netCostWei: String(netCost),
      yesShares: Number(yesShares),
      noShares: Number(noShares),
      yesBps: Number(yesBps),
    })
  }
  const outcome = (shares: bigint) => ({
    payoutWei: String(shares * UNIT),
    pnlWei: String(shares * UNIT - netCost),
  })
  return {
    mode: 'simulation' as const,
    currency: 'ETH' as const,
    netCostWei: String(netCost),
    yesShares: Number(yesShares),
    noShares: Number(noShares),
    yesBps: Number(yesBps),
    ifYes: outcome(yesShares),
    ifNo: outcome(noShares),
    trades,
  }
}

export type SimulationResult = ReturnType<typeof simulate>
