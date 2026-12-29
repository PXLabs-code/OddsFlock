import { account, end, id, proof } from './reconciliation-fixture'
import { buildTape, validTape } from '@/features/reconciliation/signals'
import { verify } from '@/features/reconciliation/verify'
import { publish } from '@/features/reconciliation/publications'
import type { Database } from '@/database/store'
export function orderFixture(wallet: string, cutoff: number, token = '1', age = 1) {
  const x = account({ pUSD: 100 }, {}, wallet)
  const receipt = x.entry(
    'BUY',
    { pUSD: -10, [token]: 100 },
    { market: 'New weather report' },
    86400 - age,
  )
  x.mark(token, '0.4')
  const delta = cutoff - end,
    a = x.a
  for (const b of [a.opening.block, a.closing.block]) {
    b.at += delta
    b.nextAt += delta
  }
  a.start += delta
  a.end += delta
  receipt.block.at += delta
  a.activity[0].at += delta
  const q = a.marks[0].quotes![0]
  q.at += delta
  q.bucketEnd += delta
  const r = verify(a, cutoff, proof)
  if (!('ledger' in r)) throw Error(r.reasons.join())
  return buildTape(
    a,
    r,
    id(1).slice(2),
    cutoff,
    new Map([
      [
        token,
        {
          observedAt: cutoff,
          asks: [{ price: 500000, size: 500000000 }],
          bids: [{ price: 400000, size: 500000000 }],
          payout: null,
        },
      ],
    ]),
  )
}
export const publishOrder = (db: Database, wallet: string, cutoff: number, token = '1', age = 1) =>
  publish(db, orderFixture(wallet, cutoff, token, age), validTape, cutoff)
