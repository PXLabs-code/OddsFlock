import type { Period } from '@/types/markets'
import { type Board, type Row, type Source, unit, windows } from '@/types/model'
import { windowStart } from '@/lib/metrics'

export const maxBuyPages = 10
export const buyPageSize = 500
export const walletCandidates = 1000

const encoder = new TextEncoder()
export async function fingerprint(value: unknown) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('')
}
export function closingTime(period: Period, observed: number) {
  const granularity = period === 'all' ? 86400 : 3600
  return Math.floor(observed / granularity) * granularity
}

export function verified(board: Board, row: Row) {
  if (
    row.reason ||
    !Number.isFinite(row.pnl) ||
    !Number.isFinite(row.roi) ||
    !Number.isFinite(row.cost) ||
    !row.cost ||
    row.cost <= 0
  )
    return false
  if (board.formula !== 'buys-v1')
    return board.formula !== 'olas-v1' || (row.source === 'agent' && !row.proof)
  const p = row.proof
  if (
    !p ||
    row.source !== 'wallet' ||
    !Number.isInteger(p.verifiedPages) ||
    p.verifiedPages < 1 ||
    p.verifiedPages > maxBuyPages ||
    !p.buyCount ||
    p.verifiedPages > p.buyCount ||
    p.verifiedPages * buyPageSize < p.buyCount ||
    (board.window === 'all' && p.openingMicro !== 0) ||
    !Array.isArray(p.pages) ||
    !p.pages.length ||
    p.pages.length > maxBuyPages ||
    p.cutoff !== board.cutoff ||
    p.start !== Math.max(0, windowStart(board.window as Period, p.cutoff))
  )
    return false
  const net = p.closingMicro - p.openingMicro
  return (
    [net, p.openingMicro, p.closingMicro, p.buyMicro, p.buyCount].every(Number.isSafeInteger) &&
    p.pages.every(
      (page) =>
        page &&
        /^[a-f0-9]{64}$/.test(page.digest) &&
        Number.isSafeInteger(page.count) &&
        Number.isSafeInteger(page.amount) &&
        page.count > 0 &&
        page.count <= buyPageSize &&
        page.amount > 0,
    ) &&
    p.pages.reduce((n, page) => n + page.count, 0) === p.buyCount &&
    p.pages.reduce((n, page) => n + page.amount, 0) === p.buyMicro &&
    row.pnl === net / unit &&
    row.cost === p.buyMicro / unit &&
    row.roi === net / p.buyMicro
  )
}

// Compare the rational values before converting to a display percentage.
// Two distinct ratios may round to the same IEEE-754 value.
function better(a: Row, b: Row, metric: 'pnl' | 'roi') {
  if (a.proof && b.proof) {
    const left = a.proof.closingMicro - a.proof.openingMicro
    const right = b.proof.closingMicro - b.proof.openingMicro
    return metric === 'pnl'
      ? left > right
      : BigInt(left) * BigInt(b.proof.buyMicro) > BigInt(right) * BigInt(a.proof.buyMicro)
  }
  return a[metric]! > b[metric]!
}

export function ranked(board: Board): Board {
  const excluded = new Map<string, number>()
  const rows = board.rows.filter((r) => {
    if (verified(board, r)) return true
    const reason = r.reason ?? (r.pnl == null ? '读取未完成' : '金额无法核对')
    excluded.set(reason, (excluded.get(reason) ?? 0) + 1)
    return false
  })
  function ranks(metric: 'pnl' | 'roi') {
    const sorted = [...rows].sort((a, b) => (better(a, b, metric) ? -1 : better(b, a, metric) ? 1 : 0))
    const result = new Map<Row, number>()
    let place = 1
    sorted.forEach((row, i) => {
      if (i && better(sorted[i - 1], row, metric)) place = i + 1
      result.set(row, place)
    })
    return result
  }
  const profit = ranks('pnl')
  const rate = ranks('roi')
  return {
    ...board,
    sample: board.rows.length,
    excluded: Object.fromEntries(excluded),
    rows: rows
      .map((r) => ({ ...r, rank: profit.get(r)!, roiRank: rate.get(r)! }))
      .sort((a, b) => a.rank - b.rank),
  }
}

// Client and server validate the same immutable fields. Transport freshness is
// deliberately outside the content digest. It is checked against time separately.
export async function validSnapshot(board: Board, source: Source, window: string) {
  const { snapshot, stale, refreshing, ...body } = board
  if (
    (stale !== undefined && typeof stale !== 'boolean') ||
    (refreshing !== undefined && typeof refreshing !== 'boolean') ||
    (body.partial !== undefined && typeof body.partial !== 'boolean') ||
    !Object.hasOwn(windows[source], window) ||
    body.source !== source ||
    body.window !== window ||
    body.formula !== (source === 'wallet' ? 'buys-v1' : 'olas-v1') ||
    !Number.isFinite(body.at) ||
    body.at <= 0 ||
    body.cutoff !== (source === 'wallet' ? closingTime(window as Period, body.at) : body.at) ||
    typeof snapshot !== 'string' ||
    !/^[0-9a-f]{64}$/.test(snapshot) ||
    !Array.isArray(body.rows) ||
    !Number.isSafeInteger(body.sample) ||
    !Number.isSafeInteger(body.total) ||
    body.total < body.sample! ||
    body.sample! > (source === 'wallet' ? walletCandidates : 100) ||
    (source === 'wallet' && body.sample !== body.total)
  )
    return false
  const exclusions = Object.values(body.excluded ?? {})
  if (body.profitRows !== undefined) {
    const profits = body.profitRows
    if (
      source !== 'wallet' ||
      !Array.isArray(profits) ||
      profits.length > Math.min(100, body.sample!) ||
      new Set(profits.map((r) => r?.address)).size !== profits.length ||
      profits.some(
        (r, i) =>
          !r ||
          r.source !== 'wallet' ||
          r.audit !== undefined ||
          typeof r.name !== 'string' ||
          typeof r.address !== 'string' ||
          !/^0x[0-9a-f]{40}$/.test(r.address) ||
          /^0x0{40}$/.test(r.address) ||
          !Number.isFinite(r.pnl) ||
          !Number.isSafeInteger(Math.round(r.pnl! * unit)) ||
          r.pnl !== Math.round(r.pnl! * unit) / unit ||
          r.roi !== null ||
          r.cost !== null ||
          r.proof !== undefined ||
          r.reason !== undefined ||
          r.count !== null ||
          r.accuracy !== null ||
          !Array.isArray(r.trend) ||
          r.trend.length ||
          (i > 0 && profits[i - 1].pnl! < r.pnl!) ||
          r.rank !== (i > 0 && profits[i - 1].pnl === r.pnl ? profits[i - 1].rank : i + 1),
      )
    )
      return false
  }
  if (
    exclusions.some((n) => !Number.isSafeInteger(n) || n <= 0) ||
    body.rows.length + exclusions.reduce((n, m) => n + m, 0) !== body.sample ||
    snapshot !== (await fingerprint(body))
  )
    return false
  const seen = new Set<string>()
  for (const r of body.rows) {
    if (
      !r ||
      r.audit !== undefined ||
      !verified(body, r) ||
      seen.has(r.address) ||
      typeof r.address !== 'string' ||
      !/^0x[0-9a-f]{40}$/.test(r.address) ||
      /^0x0{40}$/.test(r.address) ||
      typeof r.name !== 'string' ||
      !Array.isArray(r.trend) ||
      !r.trend.every(Number.isFinite) ||
      (source === 'wallet' && r.trend.at(-1) !== r.pnl)
    )
      return false
    seen.add(r.address)
  }
  const ordered = ranked(body).rows
  return body.rows.every(
    (r, i) =>
      r.address === ordered[i].address && r.rank === ordered[i].rank && r.roiRank === ordered[i].roiRank,
  )
}
