import { clear, filterRows } from '@/features/leaderboard/board'
import { validSnapshot } from '@/features/leaderboard/integrity'
import { validateWire } from '@/features/reconciliation/publications'
import { publicView, type Verification } from '@/features/reconciliation/public-view'
import { periods, streamFor, validRankings } from '@/features/reconciliation/ranking'
import { type Board, boardMaxAge, boardRefreshAt, type Source, windows } from '@/types/model'

// Use the client's actual no-filter projection. Recheck the complete rankings,
// not only the seven first-page rows. No name, address or amount leaves here.
function metrics(b: Board) {
  const amount = b.profitRows ?? b.rows
  const rate = [...b.rows].sort((a, b) => a.roiRank! - b.roiRank! || a.rank - b.rank)
  for (const [metric, expected] of [
    ['pnl', amount],
    ['roi', rate],
  ] as const) {
    const shown = filterRows(b, metric, clear, '')
    if (
      shown.length !== expected.length ||
      shown.some(
        (row, i) =>
          row.address !== expected[i].address ||
          row.rank !== (metric === 'pnl' ? expected[i].rank : expected[i].roiRank),
      )
    )
      throw Error('DISPLAY_RANK')
  }
  return { amount: amount.length, rate: rate.length }
}

const scopes = (Object.keys(windows) as Source[]).flatMap((source) =>
  Object.keys(windows[source]).map((window) => ({ source, window })),
)

export async function references(value: unknown, now: number) {
  if (!Array.isArray(value) || value.length > scopes.length) throw Error('PRELOAD_FORMAT')
  const items = new Map<string, Board>()
  for (const b of value) {
    if (!scopes.some((s) => s.source === b?.source && s.window === b?.window))
      throw Error('PRELOAD_SCOPE')
    const key = b.source + '/' + b.window
    if (items.has(key)) throw Error('PRELOAD_DUPLICATE')
    items.set(key, b)
  }
  return Promise.all(
    scopes.map(async ({ source, window }) => {
      const scope = { source, window }
      const b = items.get(source + '/' + window)
      if (!b) return { ...scope, status: 'MISSING' as const }
      try {
        if (
          b.partial ||
          b.refreshing ||
          b.at > now + 60 ||
          now - b.at >= boardMaxAge ||
          typeof b.stale !== 'boolean' ||
          (source === 'wallet' && !Array.isArray(b.profitRows)) ||
          !(await validSnapshot(b, source, window))
        )
          throw Error('PRELOAD_SNAPSHOT')
        const { amount, rate } = metrics(b)
        // Older Workers can publish the first checkpoint without marking it
        // stale. A 100-row target can still have excluded candidates once done.
        const checkpoint = source === 'wallet' && rate < 100 && (b.excluded?.['尚未核验'] ?? 0) > 0
        const refreshAt = boardRefreshAt(source, b)
        const status =
          checkpoint || b.stale || refreshAt <= now
            ? ('STALE' as const)
            : !amount || !rate
              ? ('EMPTY' as const)
              : ('CURRENT' as const)
        return {
          ...scope,
          status,
          at: b.at,
          cutoff: b.cutoff,
          sample: b.sample,
          amount,
          rate,
          refreshAt,
          checkpoint,
          snapshot: b.snapshot,
        }
      } catch {
        return { ...scope, status: 'REJECTED' as const }
      }
    }),
  )
}

export async function verification(value: unknown, now: number) {
  if (!Array.isArray(value) || value.length !== periods.length) throw Error('VERIFICATION_FORMAT')
  return Promise.all(
    periods.map(async (window, i) => {
      const wire: Verification = value[i]
      try {
        if (wire.status === 'VERIFIED') {
          if (
            Object.keys(wire).length !== 3 ||
            !(await validateWire(wire, streamFor(window), now, validRankings))
          )
            throw Error('VERIFICATION_SNAPSHOT')
          const view = publicView(wire)!
          const { amount, rate } = metrics(view)
          const expected = wire.frame.body
          // Check both sides of the wire-to-view mapping, even when the two
          // metrics have different rosters or ranks tied on one side only.
          for (const [places, rows] of [
            [expected.amount, view.profitRows!],
            [expected.rate, view.rows],
          ] as const) {
            if (
              places.length !== rows.length ||
              places.some((p, j) => p.wallet !== rows[j].address || p.rank !== rows[j].rank)
            )
              throw Error('PROJECTION')
          }
          return {
            window,
            status: wire.status,
            cutoff: wire.frame.cutoff,
            sample: expected.sample,
            amount,
            rate,
            goalReached: amount >= 100 && rate >= 100,
          }
        }
        const stale = wire.status === 'STALE'
        if (
          !['STALE', 'PENDING', 'INCOMPLETE', 'INVALID'].includes(wire.status) ||
          Object.keys(wire).length !== (stale ? 2 : 1) ||
          (stale && (!Number.isSafeInteger(wire.cutoff) || wire.cutoff! <= 0 || wire.cutoff! > now)) ||
          publicView(wire) !== undefined
        )
          throw Error('UNCERTIFIED_DATA')
        return { window, status: wire.status, ...(stale && { cutoff: wire.cutoff }) }
      } catch {
        return { window, status: 'REJECTED' as const }
      }
    }),
  )
}
