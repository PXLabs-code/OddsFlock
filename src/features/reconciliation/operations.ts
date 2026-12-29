import { address, atoms, hash, integer, requireFact } from './amount'
import { version, isToken } from './model'
import { validHeader, type Frame } from './publications'
import type { Report } from './verify'
import { shelfLife, periods } from './ranking'
import type { Period } from './model'

// A bounded public index. The full journal, including all transformations
// and unsupported fills, stays in the evidence store. Only confirmed order
// logs appear here. No transaction-level estimate is split into fills.
export const operationStream = (id: string) => 'operations/' + id
export const orders = ['latest', 'earliest', 'gain', 'loss', 'rateHigh', 'rateLow'] as const
export type Sort = (typeof orders)[number]
type Operation = {
  tx: string
  at: number
  log: number
  side: 'BUY' | 'SELL'
  token: string
  quantity: string
  gross: string
  fee: string
  basis: string
  realized: string | null
  sequence: number
}
export type Operations = {
  wallet: string
  auditId: string
  period: Period
  total: number
  closed: number
  withRate: number
  rows: Operation[]
  index: Record<Sort, number[]>
}
const limit = 100
function sorted(rows: Operation[], sort: Sort) {
  const time = sort === 'latest' || sort === 'earliest'
  const rate = sort === 'rateHigh' || sort === 'rateLow'
  const sign = sort === 'loss' || sort === 'rateLow' ? -1 : 1
  return rows
    .filter((r) => time || (r.realized !== null && (!rate || r.basis !== '0')))
    .sort((a, b) => {
      if (time) return sort === 'latest' ? b.sequence - a.sequence : a.sequence - b.sequence
      const left = BigInt(a.realized!) * (rate ? BigInt(b.basis) : 1n)
      const right = BigInt(b.realized!) * (rate ? BigInt(a.basis) : 1n)
      return left === right ? b.sequence - a.sequence : left > right ? -sign : sign
    })
    .slice(0, limit)
}
export function buildOperations(r: Report, id: string, generation: number): Frame<Operations> {
  requireFact(
    r.status === 'VERIFIED' &&
      r.eligible.amount &&
      r.verifiedAt <= generation &&
      r.ledger.executions.length === r.coverage.uniqueOrders &&
      !r.risks.includes('TX_AGGREGATE_ONLY'),
    'ORDERS_REQUIRED',
  )
  const rows = r.ledger.executions.map((e, sequence): Operation => {
    requireFact(e.basis !== null, 'MISSING_BASIS')
    return {
      ...e,
      sequence,
      quantity: String(e.quantity),
      gross: String(e.gross),
      fee: String(e.fee),
      basis: String(e.basis),
      realized: e.realized === null ? null : String(e.realized),
    }
  })
  const selected = new Map<number, Operation>()
  const index = {} as Operations['index']
  for (const order of orders) {
    index[order] = sorted(rows, order).map((r) => {
      selected.set(r.sequence, r)
      return r.sequence
    })
  }
  const closed = rows.filter((r) => r.side === 'SELL')
  const body = {
    wallet: r.wallet,
    auditId: id,
    period: r.period,
    total: rows.length,
    closed: closed.length,
    withRate: closed.filter((r) => r.basis !== '0').length,
    rows: [...selected.values()],
    index,
  }
  const frame = {
    version,
    stream: operationStream(id),
    start: r.range.start,
    cutoff: r.range.end,
    expires: r.expiresAt,
    generation,
    body,
  } as const
  requireFact(validOperations(frame), 'INVALID_OPERATION_INDEX')
  return frame
}
export function validOperations(f: Frame<Operations>) {
  try {
    const b = f.body
    if (
      !validHeader(f, operationStream(b.auditId)) ||
      !/^[a-f0-9]{64}$/.test(b.auditId) ||
      !address(b.wallet) ||
      !periods.includes(b.period) ||
      f.expires !== f.cutoff + shelfLife(b.period) ||
      f.start !==
        (b.period === 'all' ? 0 : f.cutoff - { day: 1, week: 7, month: 30 }[b.period] * 86400) ||
      Object.keys(b).length !== 8 ||
      integer(b.total) < integer(b.closed) ||
      b.closed < integer(b.withRate) ||
      !Array.isArray(b.rows) ||
      b.rows.length > limit * orders.length ||
      Object.keys(b.index).length !== orders.length
    )
      return false
    const ids = new Set<string>(),
      sequences = new Set<number>()
    let previous = f.start
    for (const r of [...b.rows].sort((a, b) => a.sequence - b.sequence)) {
      const id = hash(r.tx) + '/' + integer(r.log)
      const gross = atoms(r.gross, false),
        q = atoms(r.quantity, false),
        fee = atoms(r.fee, false),
        basis = atoms(r.basis, false)
      if (
        Object.keys(r).length !== 11 ||
        !isToken(r.token) ||
        integer(r.at) < previous ||
        r.at <= f.start ||
        r.at > f.cutoff ||
        integer(r.sequence) >= b.total ||
        sequences.has(r.sequence) ||
        ids.has(id) ||
        !gross ||
        gross > q ||
        (r.side === 'SELL'
          ? r.realized !== String(gross - fee - basis)
          : r.side !== 'BUY' || r.realized !== null || basis !== gross)
      )
        return false
      ids.add(id)
      sequences.add(r.sequence)
      previous = r.at
    }
    const visible = new Set<number>()
    for (const order of orders) {
      const indices = b.index[order]
      const count =
        order === 'latest' || order === 'earliest'
          ? b.total
          : order === 'gain' || order === 'loss'
            ? b.closed
            : b.withRate
      const wanted = sorted(b.rows, order)
      if (
        !Array.isArray(indices) ||
        indices.length !== Math.min(limit, count) ||
        wanted.length !== indices.length ||
        indices.some(
          (i, n) =>
            i !== wanted[n].sequence ||
            (order === 'latest' && i !== b.total - n - 1) ||
            (order === 'earliest' && i !== n),
        )
      )
        return false
      for (const i of indices) visible.add(i)
    }
    return visible.size === b.rows.length
  } catch {
    return false
  }
}
