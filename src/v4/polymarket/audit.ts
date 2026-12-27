import { createPolymarket } from './index'
import type { ClosedRow } from '../metrics'
import type { Period } from '../types'
import type { Options } from './source'

// Independent floating point cross-check. Perturbing prices is a sensitivity
// experiment, not a claim about the precision of the upstream matching engine.
function compare(rows: ClosedRow[], bps: number) {
  const pnl = rows.reduce((sum, r) => sum + r.realized_pnl, 0)
  function ratio(shift: number) {
    const cost = rows.reduce(
      (sum, r) => sum + r.total_size * Math.min(1, Math.max(0, r.avg_price + shift)),
      0,
    )
    const value = (pnl * 10000) / cost
    return Number.isFinite(value) ? Math.sign(value) * Math.round(Math.abs(value)) : null
  }
  const raw = ratio(0),
    low = ratio(-0.00005),
    high = ratio(0.00005)
  return {
    differenceBps: raw === null ? null : raw - bps,
    halfTickMaxShiftBps:
      low === null || high === null || raw === null
        ? null
        : Math.max(Math.abs(low - raw), Math.abs(high - raw)),
  }
}

export async function auditPeriod(period: Period, options: Options = {}) {
  const now = options.now ?? Date.now
  const samples = new Map<string, ClosedRow[]>()
  const api = createPolymarket({ ...options, onSample: (address, rows) => samples.set(address, rows) })
  async function run() {
    samples.clear()
    const start = now()
    const board = await api.getBoard(
      { asOf: Math.floor(start / 1000), viewer: { id: 'demo-a', nextCreationAt: 0 }, agents: [] },
      period,
    )
    const end = now()
    const stats = api.takeStats()
    const rows = board.references.map((a) => {
      const sample = samples.get(a.polymarketAddress)
      return {
        address: a.polymarketAddress,
        pnlMicro: a.pnlMicro,
        ...a.closed,
        fetchedAt: a.fetchedAt,
        closedPages: a.closedPages,
        checked: a.coverage?.checked ?? null,
        missingCost: a.coverage?.missingCost ?? null,
        interruption:
          a.closed.reason !== 'incomplete'
            ? null
            : a.coverage?.missingCost
              ? 'cost_gap'
              : a.closedPages
                ? 'page_limit'
                : 'read_failed',
        check: sample && a.closed.roiBps !== null ? compare(sample, a.closed.roiBps) : null,
      }
    })
    const count = rows.length
    const eligible = rows.filter((r) => r.roiBps !== null).length
    const ages = rows.flatMap((r) => (r.fetchedAt === null ? [] : [Math.floor(end / 1000) - r.fetchedAt]))
    const lookups = stats.requests + stats.hits + stats.joined + stats.rejected
    return {
      asOf: board.asOf,
      listingFailed: board.referencesError,
      elapsedMs: end - start,
      ...stats,
      hitRate: lookups ? stats.hits / lookups : null,
      oldestReadSeconds: ages.length ? Math.max(...ages) : null,
      count,
      pnl: rows.filter((r) => r.pnlMicro !== null).length,
      eligible,
      roiCoverage: count ? eligible / count : null,
      rows,
    }
  }
  return { period, cold: await run(), warm: await run() }
}
