import { account, addr, id, begin, end } from './reconciliation-fixture'
import { buildRankings, type Candidate } from '@/features/reconciliation/ranking'
import { verify } from '@/features/reconciliation/verify'
import type { Period } from '@/features/reconciliation/model'

// Deterministic synthetic cohort, confined to test processes.
export function cohort() {
  const roster = Array.from({ length: 1000 }, (_, i) => addr(i + 1))
  const candidates: Candidate[] = roster.map((wallet, i) => {
    const x = account({ pUSD: 1000 }, {}, wallet)
    if (i === 0) x.entry('LIQUIDITY_REWARD', { pUSD: 400 })
    else if (i < 4) {
      x.entry('BUY', { pUSD: i === 1 ? -600 : -50, 1: i === 1 ? 1000 : 200 })
      x.mark('1', i === 1 ? '0.8' : '0.75')
    }
    const report = i < 4 ? x.report() : verify(x.a, end + 100)
    return { wallet, name: 'Fixture ' + (i + 1), auditId: id(i + 1).slice(2), report }
  })
  return { roster, candidates, frame: buildRankings('day', begin, end, end + 100, roster, candidates) }
}
export function syntheticFrame(period: Period, cutoff: number, size = 100) {
  const { frame } = cohort()
  const start = period === 'all' ? 0 : cutoff - { day: 1, week: 7, month: 30 }[period] * 86400
  const body = frame.body
  const base = body.results.find((r) => r.name === 'Fixture 2')!
  const results = Array.from({ length: size }, (_, i) => ({
    ...base,
    address: addr(i + 1),
    auditId: id(i + 1).slice(2),
    name: 'Fixture ' + (i + 1),
    checked: cutoff + 5,
  }))
  const places = results.map((r) => ({ wallet: r.address, rank: 1 }))
  return {
    ...frame,
    start,
    cutoff,
    generation: cutoff + 5,
    expires: cutoff + (period === 'all' ? 86700 : 3900),
    stream: 'board/' + period,
    body: {
      ...body,
      period,
      amount: places,
      rate: places,
      results,
      counts: { VERIFIED: size, INCOMPLETE: 1000 - size },
      rateCount: size,
    },
  }
}
