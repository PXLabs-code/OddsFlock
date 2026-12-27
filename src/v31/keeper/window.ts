import type { KeeperMarket, KeeperStage } from './status'

type CutoffMarket = Pick<KeeperMarket, 'closesAt' | 'eligibleAt' | 'state'>
const final = (m: CutoffMarket) => m.state === 'resolved' || m.state === 'void'

// Use the same validated block as the table. A local clock cannot advance
// trading, report eligibility, a price lock or a settlement.
export function pendingWindow(markets: readonly CutoffMarket[]) {
  const pending = markets.filter((m) => !final(m))
  if (!pending.length) return null
  const closesAt = Math.min(...pending.map((m) => m.closesAt))
  const group = markets.filter((m) => m.closesAt === closesAt)
  const active = group.filter((m) => !final(m))
  const stages = new Set<KeeperStage>(active.map((m) => m.state))
  return {
    closesAt,
    eligibleAt: Math.min(...active.map((m) => m.eligibleAt)),
    state: stages.size === 1 ? active[0].state : ('mixed' as const),
    total: group.length,
    ended: group.length - active.length,
  }
}
