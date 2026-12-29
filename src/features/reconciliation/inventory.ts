import { atoms, min, requireFact, hash, integer } from './amount'
import { isCash, type Balance, type LotOrigin, kinds } from './model'

type Batch = {
  at: number
  evidence: string
  quantity: bigint
  cost: bigint | null
  originalQuantity: bigint
  originalCost: bigint | null
  origin?: LotOrigin
  fee: bigint
  owner: string
}
export type Consumption = {
  owner: string
  at: number
  evidence: string
  quantity: bigint
  cost: bigint | null
  originalQuantity: bigint
  originalCost: bigint | null
  origin?: LotOrigin
  fee: bigint
  usedBefore: bigint
  remaining: bigint
  remainingCost: bigint | null
}
type Holding = {
  lots: Batch[]
  head: number
  size: bigint
  averageCost: bigint | null
}
export const sumCost = (a: bigint | null, b: bigint | null) => (a === null || b === null ? null : a + b)
export const gain = (proceeds: bigint, basis: bigint | null) => (basis === null ? null : proceeds - basis)
const share = (cost: bigint | null, q: bigint, size: bigint) => (cost === null ? null : (cost * q) / size)

// FIFO and moving average are maintained independently. Allocate integer
// remainders to the last quantity consumed so closing a lot leaves no dust.
export class Inventory {
  private holdings = new Map<string, Holding>()
  private owner: string
  constructor(owner: string, balances: Balance[], at: number) {
    this.owner = owner
    for (const b of balances) {
      if (isCash(b.asset)) continue
      const size = atoms(b.quantity, false)
      if (!size && !b.lots?.length) continue
      if (!b.lots?.length) {
        this.buy(b.asset, size, null, at, 'OPENING_BASIS_MISSING')
        continue
      }
      let last = 0
      for (const lot of b.lots) {
        requireFact(
          Number.isSafeInteger(lot.acquiredAt) &&
            lot.acquiredAt >= last &&
            lot.acquiredAt <= at &&
            lot.evidence,
          'OPENING_LOT',
        )
        last = lot.acquiredAt
        const cost = lot.cost === null ? null : atoms(lot.cost, false)
        const quantity = atoms(lot.quantity, false)
        const originalQuantity =
          lot.originalQuantity === undefined ? quantity : atoms(lot.originalQuantity, false)
        const originalCost =
          lot.originalCost === undefined
            ? cost
            : lot.originalCost === null
              ? null
              : atoms(lot.originalCost, false)
        requireFact(
          originalQuantity >= quantity &&
            ((originalCost === null && cost === null) ||
              (originalCost !== null &&
                cost !== null &&
                originalCost >= cost &&
                (originalQuantity !== quantity || cost === originalCost))),
          'OPENING_ORIGIN',
        )
        if (lot.origin) {
          hash(lot.origin.tx)
          integer(lot.origin.index)
          requireFact(kinds.includes(lot.origin.kind), 'OPENING_ORIGIN')
          if (lot.origin.orderLog !== undefined) integer(lot.origin.orderLog)
        }
        this.buy(
          b.asset,
          quantity,
          cost,
          lot.acquiredAt,
          lot.evidence,
          atoms(lot.fee ?? '0', false),
          cost,
          lot.origin,
          originalQuantity,
          originalCost,
        )
      }
      requireFact(this.size(b.asset) === size, 'OPENING_LOT_QUANTITY')
      if (b.averageCost !== undefined)
        this.holdings.get(b.asset)!.averageCost = atoms(b.averageCost, false)
    }
  }
  size(token: string) {
    return this.holdings.get(token)?.size ?? 0n
  }
  buy(
    token: string,
    quantity: bigint,
    cost: bigint | null,
    at: number,
    evidence: string,
    fee = 0n,
    average = cost,
    origin?: LotOrigin,
    originalQuantity = quantity,
    originalCost = cost,
  ) {
    requireFact(
      quantity > 0n && (cost === null || cost >= 0n) && (average === null || average >= 0n),
      'INVALID_LOT',
    )
    const h: Holding = this.holdings.get(token) ?? { lots: [], head: 0, size: 0n, averageCost: 0n }
    h.lots.push({
      at,
      evidence,
      quantity,
      cost,
      originalQuantity,
      originalCost,
      ...(origin && { origin }),
      fee,
      owner: this.owner,
    })
    h.size += quantity
    h.averageCost = sumCost(h.averageCost, average)
    this.holdings.set(token, h)
  }
  take(token: string, quantity: bigint) {
    const h = this.holdings.get(token)
    requireFact(h && quantity > 0n && quantity <= h.size, 'NEGATIVE_POSITION')
    const sources: Consumption[] = []
    const average = share(h.averageCost, quantity, h.size)
    h.size -= quantity
    h.averageCost = h.size === 0n ? 0n : h.averageCost === null ? null : h.averageCost - average!
    let cost: bigint | null = 0n,
      left = quantity
    while (left > 0n) {
      const lot = h.lots[h.head]
      const usedBefore = lot.originalQuantity - lot.quantity
      const amount = min(left, lot.quantity)
      const used = share(lot.cost, amount, lot.quantity)
      cost = sumCost(cost, used)
      if (lot.cost !== null) lot.cost -= used!
      lot.quantity -= amount
      sources.push({
        ...lot,
        usedBefore,
        quantity: amount,
        cost: used,
        remaining: lot.quantity,
        remainingCost: lot.cost,
      })
      if (!lot.quantity) h.head++
      left -= amount
    }
    return { cost, average, sources }
  }
  totals() {
    let basis: bigint | null = 0n,
      average: bigint | null = 0n
    let missing = 0
    const lots = [],
      averageCosts: Record<string, bigint | null> = {}
    for (const [token, h] of this.holdings) {
      if (h.size) averageCosts[token] = h.averageCost
      average = sumCost(average, h.averageCost)
      for (let i = h.head; i < h.lots.length; i++) {
        const lot = h.lots[i]
        basis = sumCost(basis, lot.cost)
        if (lot.cost === null) missing++
        lots.push({ token, ...lot })
      }
    }
    return { basis, average, missing, lots, averageCosts }
  }
}

export function allocate(total: bigint | null, quantities: bigint[]) {
  let remaining = quantities.reduce((a, b) => a + b, 0n)
  return quantities.map((q) => {
    requireFact(q > 0n, 'INVALID_ALLOCATION')
    const value = share(total, q, remaining)
    if (total !== null) total -= value!
    remaining -= q
    return value
  })
}
