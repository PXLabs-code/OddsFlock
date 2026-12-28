import type { Period } from '@/types/markets'
import { type Board, type Row, type Source, type Fill, type Pending, isOpen } from '@/types/model'
import { cached, seconds, type Runtime, type Snapshot } from '@/services/cache/store'
import {
  retryAfter,
  agents,
  agentPage,
  candidateStats,
  positions,
  walletPage,
  wallets,
} from '@/services/markets/sources'

export function ranked(board: Board): Board {
  const rows = board.rows.filter(
    (r) => !r.reason && r.pnl !== null && r.roi !== null && r.cost !== null && r.cost > 0,
  )
  const rank = (r: Row, metric: 'pnl' | 'roi') =>
    1 + rows.filter((other) => other[metric]! > r[metric]!).length
  return {
    ...board,
    rows: rows
      .map((r) => ({ ...r, rank: rank(r, 'pnl'), roiRank: rank(r, 'roi') }))
      .sort((a, b) => a.rank - b.rank),
  }
}

type Draft = { board: Board; queue: number[]; retries: number[] }
async function calculate(period: Period, saved: string, persistent: boolean) {
  const prior: Draft | null = saved ? JSON.parse(saved) : null
  const draft =
    prior && seconds() - prior.board.at < 1200
      ? prior
      : await wallets(period).then((board) => ({
          board,
          queue: board.rows.map((_, i) => i),
          retries: [] as number[],
        }))
  const { board, queue, retries } = draft
  if (!board.rows.length) throw Error('EMPTY_CANDIDATES')
  // Each candidate can consume up to 11 upstream requests. Checkpoint batches
  // separately from the last published board, including the original cutoff.
  do {
    const batch = queue.splice(0, 3)
    await Promise.all(
      batch.map(async (i) => {
        const row = board.rows[i]
        try {
          const data = await candidateStats(period, row.address, board.at)
          board.rows[i] = { ...row, ...data }
        } catch {
          retries.push(i)
        }
      }),
    )
  } while (!persistent && queue.length && !retryAfter())
  if (queue.length) return { work: JSON.stringify(draft), retry: !!retryAfter() }
  const result = ranked(board)
  if (retries.length) {
    draft.queue = retries
    draft.retries = []
    return {
      data: result.rows.length ? { ...result, partial: true } : undefined,
      work: JSON.stringify(draft),
      retry: true,
    }
  }
  return { data: result }
}

export function boardSnapshot(runtime: Runtime, source: Source, window: string) {
  const now = seconds()
  // Wallet PnL is hourly. Allow four minutes for the new source observations.
  const ttl = source === 'wallet' ? 3600 - (now % 3600) + 240 : 900
  return cached<Board>(
    runtime,
    'board:' + source + ':' + window,
    ttl,
    21600,
    async (work) =>
      source === 'agent'
        ? { data: ranked(await agents(window)) }
        : calculate(window as Period, work, !!runtime.db),
    retryAfter,
  )
}
export function tradeSnapshot(runtime: Runtime, source: Source, address: string, cursor: string) {
  return cached(
    runtime,
    ['detail', source, address, cursor].join(':'),
    cursor ? 900 : 120,
    cursor ? 43200 : 5400,
    async () => ({
      data: await (source === 'agent' ? agentPage(address, cursor) : walletPage(address, cursor)),
    }),
    retryAfter,
  )
}
export function positionSnapshot(runtime: Runtime, address: string) {
  return cached(
    runtime,
    'detail:positions:v2:' + address,
    180,
    1800,
    async () => ({ data: await positions(address) }),
    retryAfter,
  )
}

// Look up older trades only for the live conditions returned by the server.
// Keep the normal activity cursor, quote requests and simulator feed untouched.
async function openActivity(address: string, conditions: string[]) {
  const rows: Fill[] = []
  const queue: { ids: string[]; cursor: string }[] = []
  for (let i = 0; i < conditions.length; i += 20)
    queue.push({ ids: conditions.slice(i, i + 20), cursor: '' })
  const deadline = Date.now() + 14000
  for (let n = 0; queue.length && n < 13 && rows.length < 500 && Date.now() < deadline; n++) {
    const { ids, cursor } = queue.shift()!
    const page = await walletPage(address, cursor, false, ids)
    rows.push(...page.rows)
    if (page.next && page.next !== cursor) queue.push({ ids, cursor: page.next })
    else if (page.next) throw Error('REPEAT')
  }
  return { rows, partial: !!queue.length }
}

export async function pendingSnapshot(runtime: Runtime, address: string): Promise<Snapshot<Pending>> {
  const current = await positionSnapshot(runtime, address)
  const positions = current.value
  if (!positions || current.updating) return { ...current, value: undefined }
  const active = positions.filter(isOpen)
  const ids = [...new Set(active.flatMap((p) => (p.condition && p.token ? [p.condition] : [])))].sort()
  if (!ids.length) return { ...current, value: { positions, rows: [] } }
  const trades = await cached(
    runtime,
    'detail:pending:' + address,
    180,
    1800,
    async () => ({ data: await openActivity(address, ids) }),
    retryAfter,
  )
  if (!trades.value && trades.updating) return { ...trades, value: undefined }
  const stale = !!(current.stale || trades.stale)
  return {
    ...trades,
    stale,
    value: { positions, ...(trades.value ?? { rows: [], partial: true }), stale },
  }
}
