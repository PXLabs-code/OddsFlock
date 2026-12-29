import type { Period } from '@/types/markets'
import { periodStart } from '@/features/trading/period-activity'
import {
  type Board,
  type Source,
  type Fill,
  type Pending,
  isOpen,
  boardMaxAge,
  boardRefreshAt,
} from '@/types/model'
import {
  archiveKey,
  cached,
  seconds,
  SnapshotStore,
  type Runtime,
  type Snapshot,
} from '@/services/cache/store'
import {
  fingerprint,
  closingTime,
  validSnapshot,
  ranked,
  verified,
  walletCandidates,
} from '@/features/leaderboard/integrity'
export { ranked } from '@/features/leaderboard/integrity'
import {
  retryAfter,
  agents,
  agentPage,
  candidateStats,
  positions,
  walletPage,
  wallets,
} from '@/services/markets/sources'

type Draft = { board: Board; queue: number[]; retries: number[]; attempts: number; width?: number }
const batchSize = (board: Board) => (board.rows.length >= 100 ? 6 : 3)
function resume(saved: string, period: Period): Draft | null {
  if (!saved) return null
  try {
    const draft: Draft = JSON.parse(saved)
    const { board, queue, retries } = draft
    const now = seconds()
    if (
      board.formula !== 'buys-v1' ||
      !Array.isArray(board.profitRows) ||
      board.window !== period ||
      board.source !== 'wallet' ||
      !Array.isArray(board.rows) ||
      !board.rows.length ||
      board.rows.length > walletCandidates ||
      board.rows.length !== board.total ||
      !Array.isArray(queue) ||
      !queue.length ||
      !Array.isArray(retries) ||
      new Set([...queue, ...retries]).size !== queue.length + retries.length ||
      // The disjoint queues must cover every unfinished row exactly once.
      board.rows.filter((r) => r.pnl === null && !r.reason).length !== queue.length + retries.length ||
      new Set(board.rows.map((r) => r.address)).size !== board.rows.length ||
      !board.rows.every(
        (r) =>
          r.source === 'wallet' &&
          /^0x[0-9a-f]{40}$/.test(r.address) &&
          (r.pnl === null ? !r.proof : verified(board, r)),
      ) ||
      !Number.isSafeInteger(board.at) ||
      board.at > now ||
      now - board.at >= 3600 ||
      Math.floor(board.at / 3600) !== Math.floor(now / 3600) ||
      board.cutoff !== closingTime(period, now) ||
      !Number.isSafeInteger(draft.attempts) ||
      draft.attempts < 0 ||
      (draft.width !== undefined &&
        (!Number.isInteger(draft.width) || draft.width < 1 || draft.width > batchSize(board))) ||
      ![...queue, ...retries].every(
        (i) => Number.isInteger(i) && board.rows[i]?.pnl === null && !board.rows[i].reason,
      )
    )
      return null
    return draft
  } catch {
    return null
  }
}

type Calculation = { data?: Board; retry?: boolean; deferFor?: number; work?: string }
function quotaDelay(error: unknown) {
  if (!(error instanceof Error)) return
  // The cache also honors the longest upstream deadline for this source.
  if (error.message === 'UPSTREAM_COOLDOWN' || error.message === 'READ_QUEUE_FULL') return 3
  if (error.message === 'LOCAL_RATE_LIMIT') return 10
}
async function calculate(
  period: Period,
  saved: string,
  persistent: boolean,
  previous: Board | undefined,
  shareCooldown: () => Promise<void>,
): Promise<Calculation> {
  let draft = resume(saved, period)
  if (!draft) {
    const board = await wallets(period)
    draft = {
      board: { ...board, source: 'wallet', window: period },
      // Sweep across the entire PnL range before revisiting adjacent ranks.
      queue: board.rows.map((_, i) => i).sort((a, b) => (a % 25) - (b % 25) || a - b),
      retries: [],
      attempts: 0,
    }
  }
  const { board, queue, retries } = draft
  if (!board.rows.length) throw Error('EMPTY_CANDIDATES')
  // Save each small batch separately from the last published board. No
  // observation from an earlier hour is carried into a new candidate pool.
  let covered = board.rows.filter((r) => r.proof).length
  const target = 100
  const first = queue.length === board.rows.length && draft.attempts === 0
  do {
    if ((!saved || saved === '{}') && first && board.profitRows?.length === 100) break
    const width = draft.width ?? batchSize(board)
    const batch = queue.splice(0, width)
    const outcomes = await Promise.allSettled(
      batch.map(async (i) => {
        const row = board.rows[i]
        const data = await candidateStats(period, row.address, board.at).catch(async (error) => {
          if (error instanceof Error && error.message === 'UPSTREAM_COOLDOWN') await shareCooldown()
          throw error
        })
        board.rows[i] = { ...row, ...data }
        if ('proof' in data && data.proof) covered++
      }),
    )
    if (Math.floor(board.at / 3600) !== Math.floor(seconds() / 3600)) return { work: '{}' }
    // Preserve sweep order even when responses settle out of order. Only
    // genuine failures enter the retry pass. Throttled rows are still due.
    const deferred: number[] = []
    let deferFor = 0,
      failed = 0
    for (const [i, outcome] of outcomes.entries()) {
      if (outcome.status === 'fulfilled') continue
      const wait = quotaDelay(outcome.reason)
      if (wait) {
        deferred.push(batch[i])
        deferFor = Math.max(deferFor, wait)
      } else {
        retries.push(batch[i])
        failed++
      }
    }
    if (deferred.length) {
      queue.unshift(...deferred)
      draft.width = Math.max(1, Math.floor(width / 2))
    } else if (!failed && width < batchSize(board)) {
      draft.width = width + 1
    }
    // Keep one parallel group per persistent lease. A final successful
    // batch can reach the goal even if a peer was rate limited.
    const complete = board.profitRows?.length === 100 && covered >= target
    if (!complete && queue.length && (deferFor || failed === batch.length))
      return { work: JSON.stringify(draft), retry: failed > 0, deferFor }
  } while (!persistent && board.rows.length < 100 && queue.length && !retryAfter() && covered < target)
  if (board.profitRows?.length === 100 && (queue.length || covered >= target)) {
    const complete = covered >= target
    const checkpoint =
      !previous?.profitRows?.length ||
      covered >= previous.rows.length + 10 ||
      (previous.rows.length === 0 && covered > 0)
    const work = complete ? undefined : JSON.stringify(draft)
    if (
      !complete &&
      (!checkpoint ||
        (previous &&
          !previous.partial &&
          (previous.rows.length >= target || !previous.excluded?.['尚未核验'])))
    )
      return { work, deferFor: retryAfter() }
    const pending = new Set(queue)
    const data = ranked({
      ...board,
      rows: board.rows.map((r, i) => (pending.has(i) ? { ...r, reason: '尚未核验' } : r)),
    })
    return { data, work, deferFor: complete ? 0 : retryAfter() }
  }
  if (queue.length) return { work: JSON.stringify(draft), deferFor: retryAfter() }
  const result = ranked(board)
  if (retries.length) {
    draft.queue = retries
    draft.retries = []
    draft.attempts++
    // A retry budget is not permission to replace a complete generation.
    // Only a cold start may present a visibly partial reference.
    const partial = result.rows.length ? { ...result, partial: true } : undefined
    if (draft.attempts >= 3 && partial && !retryAfter() && (!previous || previous.partial))
      return { data: partial }
    return { data: partial, work: JSON.stringify(draft), retry: true }
  }
  return { data: result }
}

const cacheKey = (source: Source, window: string) => 'board:' + source + ':' + window
export async function archivedBoard(runtime: Runtime, source: Source, window: string, id: string) {
  const stored = await new SnapshotStore(runtime.db).get(archiveKey(cacheKey(source, window), id))
  if (!stored.payload || stored.expires <= seconds()) return
  try {
    const board: Board = JSON.parse(stored.payload)
    if (board?.snapshot === id && (await validSnapshot(board, source, window))) return board
  } catch {
    // Never silently replace a damaged archive with the current leaderboard.
    return
  }
}

export async function boardSnapshot(runtime: Runtime, source: Source, window: string) {
  const snapshot = await cached<Board>(
    runtime,
    cacheKey(source, window),
    900,
    boardMaxAge,
    async (work, _failures, previous, shareCooldown) => {
      let result: Calculation
      try {
        result =
          source === 'agent'
            ? { data: ranked({ ...(await agents(window)), source, window }) }
            : await calculate(window as Period, work, !!runtime.db, previous, shareCooldown)
      } catch (error) {
        const deferFor = quotaDelay(error)
        if (deferFor) return { deferFor }
        throw error
      }
      if (!result.data) return result
      const data = result.data
      if (source === 'agent' && previous && data.at < previous.at) return { retry: true }
      const snapshot = await fingerprint(data)
      const nextAt = data.partial
        ? seconds() + 60
        : source === 'wallet'
          ? boardRefreshAt(source, data)
          : seconds() + 900
      return {
        ...result,
        data: { ...data, snapshot },
        snapshot,
        nextAt,
        expiresAt: Math.floor(data.at) + boardMaxAge,
      }
    },
    () => retryAfter(source),
    (b, now) =>
      (source !== 'wallet' || Array.isArray(b.profitRows)) &&
      b.at <= now + 60 &&
      b.at + boardMaxAge > now &&
      validSnapshot(b, source, window),
  )
  if (snapshot.value && (snapshot.value.partial || boardRefreshAt(source, snapshot.value) <= seconds()))
    snapshot.stale = true
  return snapshot
}
export async function periodPage(
  runtime: Runtime,
  source: Source,
  address: string,
  window: string,
  end: number,
  cursor: string,
  prior: string,
  preview = false,
) {
  const boundary = periodStart({ window, end })
  const from = prior ? 0 : boundary,
    to = prior ? boundary : end
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from)
    throw Error('BAD_RANGE')
  const id = await fingerprint([address, window, end, cursor, prior, preview])
  return cached(
    { db: runtime.db },
    'detail:' + source + ':period-v2:' + id,
    900,
    3600,
    async () => {
      if (source === 'agent' && cursor && Number(cursor.split(':')[0]) !== to) throw Error('CURSOR')
      const page =
        source === 'wallet'
          ? await walletPage(
              address,
              cursor,
              !prior,
              prior ? prior.split(',') : undefined,
              { start: from + 1, end: to },
              true,
              preview,
            )
          : await agentPage(address, cursor || to + ':0')
      if (page.next && (page.next === cursor || !page.rows.length)) throw Error('CURSOR')
      if (source === 'wallet' && page.rows.some((f) => f.at <= from || f.at > to))
        throw Error('OUTSIDE_PERIOD')
      const rows = page.rows.filter((f) => f.at > from && f.at <= to)
      return { data: { ...page, rows, next: rows.length === page.rows.length ? page.next : null } }
    },
    () => retryAfter(source === 'agent' ? 'bets' : 'wallet'),
  )
}
export function tradeSnapshot(runtime: Runtime, source: Source, address: string, cursor: string) {
  return cached(
    runtime,
    ['detail', source, 'history-v2', address, cursor].join(':'),
    cursor ? 900 : 120,
    cursor ? 43200 : 5400,
    async () => ({
      data: await (source === 'agent' ? agentPage(address, cursor) : walletPage(address, cursor)),
    }),
    () => retryAfter(source === 'agent' ? 'bets' : 'wallet'),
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
  const visited = new Set<string>()
  for (let i = 0; i < conditions.length; i += 20)
    queue.push({ ids: conditions.slice(i, i + 20), cursor: '' })
  const deadline = Date.now() + 14000
  for (let n = 0; queue.length && n < 13 && rows.length < 500 && Date.now() < deadline; n++) {
    const { ids, cursor } = queue.shift()!
    const step = ids.join(',') + '/' + cursor
    if (visited.has(step)) throw Error('REPEAT')
    visited.add(step)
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
    'detail:pending-v2:' + (await fingerprint([address, ids])),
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
