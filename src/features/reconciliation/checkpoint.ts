import { atoms, requireFact } from './amount'
import { type Audit, type Lot, type Snapshot, version, isCash } from './model'
import type { Report } from './verify'

// A continuation needs both FIFO lots and the independent moving basis.
// Marks and historical state still have to be checked at the next boundary.
export function continuation(a: Audit, r: Report): Snapshot {
  requireFact(
    r.status === 'VERIFIED' &&
      r.version === version &&
      r.wallet === a.wallet &&
      r.range.end === a.end &&
      r.range.closingBlock.hash === a.closing.block.hash,
    'UNVERIFIED_CHECKPOINT',
  )
  const byToken = new Map<string, Lot[]>()
  for (const lot of r.ledger.closingLots) {
    requireFact(
      lot.cost != null && atoms(String(lot.cost), false) >= 0n && atoms(String(lot.quantity), false) > 0n,
      'CHECKPOINT_BASIS',
    )
    const lots = byToken.get(lot.token) ?? []
    lots.push({
      quantity: String(lot.quantity),
      cost: String(lot.cost),
      acquiredAt: lot.at,
      evidence: lot.evidence,
      ...(lot.origin && { origin: lot.origin }),
      originalQuantity: String(lot.originalQuantity),
      originalCost: lot.originalCost === null ? null : String(lot.originalCost),
      fee: String(lot.fee),
    })
    byToken.set(lot.token, lots)
  }
  const seen = new Set<string>()
  const balances = a.closing.balances.map(({ asset, quantity }) => {
    requireFact(
      !seen.has(asset) && atoms(String(r.closing.balances[asset]), false) === atoms(quantity, false),
      'CHECKPOINT_BALANCE',
    )
    seen.add(asset)
    if (isCash(asset) || quantity === '0') return { asset, quantity }
    const lots = byToken.get(asset)
    const average = r.ledger.closingAverageCosts[asset]
    requireFact(
      lots &&
        lots.reduce((n, l) => n + atoms(l.quantity), 0n) === atoms(quantity, false) &&
        average != null &&
        atoms(String(average), false) >= 0n,
      'CHECKPOINT_LOT',
    )
    byToken.delete(asset)
    return { asset, quantity, lots, averageCost: String(average) }
  })
  requireFact(
    !byToken.size &&
      seen.size === Object.keys(r.closing.balances).length &&
      a.closing.block.hash === r.range.closingBlock.hash &&
      atoms(a.closing.otherAssets, false) - atoms(a.closing.liabilities, false) ===
        atoms(String(r.closing.other)),
    'CHECKPOINT_CONTENT',
  )
  return { ...a.closing, balances }
}
