// An activity row without a visible position has no implicit terminal balance.
// This module reconstructs just one sale, at its transaction in a finalized
// Polygon block. No result is carried forwards/backwards to other trades.
import { address, atoms, canonical, hash, integer } from '@/features/reconciliation/amount'
import {
  candidates,
  decodeEvents,
  hexInt,
  positionParts,
  topics,
  type Log,
  type RpcReceipt,
} from '@/features/reconciliation/polygon'
import { unit, type Fill } from '@/types/model'

export type Sale = Pick<Fill, 'hash' | 'at' | 'side' | 'token' | 'condition' | 'size' | 'price'>
type Missing = 'BUDGET' | 'COOLDOWN' | 'TIMEOUT' | 'UNFINALIZED' | 'INVALID' | 'UNAVAILABLE' | 'NO_BOOK'
export type SaleTimeout = {
  stage: 'RECEIPT' | 'BALANCES' | 'CODE' | 'RECHECK'
  node: 'DRPC' | 'PUBLICNODE' | 'BOTH'
  elapsedMs: number
  limitMs: number
}
export type SaleRpcError = {
  stage: SaleTimeout['stage']
  node: Exclude<SaleTimeout['node'], 'BOTH'>
  method:
    | 'eth_chainId'
    | 'eth_getBlockByNumber'
    | 'eth_getTransactionReceipt'
    | 'eth_call'
    | 'eth_getStorageAt'
    | 'eth_getLogs'
    | 'eth_getCode'
  code: -32602
}
export type InventoryProof =
  | { kind: 'UNOBSERVED'; reason: Exclude<Missing, 'TIMEOUT' | 'UNAVAILABLE'> }
  | { kind: 'UNOBSERVED'; reason: 'TIMEOUT'; timeout?: SaleTimeout }
  | { kind: 'UNOBSERVED'; reason: 'UNAVAILABLE'; rpcErrors?: SaleRpcError[] }
  | { kind: 'SETTLED'; payout: number }
  | {
      kind: 'CLOSED_POSITION'
      firstAt: number
      lastAt: number
      remaining: number
      sourceBefore: number
      sourceShares: number
    }
  | {
      kind: 'CLOSED_SERIES'
      firstAt: number
      lastAt: number
      remaining: number
      soldLater: number
      laterCount: number
      sourceBefore: number
      sourceShares: number
    }
  | {
      kind: 'POLYGON'
      issuer: 'ctf' | 'manager'
      block: number
      blockAt: number
      txIndex: number
      orderIndex: number
      finalized: number
      observedAt: number
      witnesses: 2
      sourceBefore: number
      sourceShares: number
      blockAfter: number
      digest: string
    }
export const missing = (reason: Missing): InventoryProof => ({ kind: 'UNOBSERVED', reason })
export function check(value: unknown, reason: Missing = 'INVALID'): asserts value {
  if (!value) throw Error(reason)
}
export function record(raw: unknown) {
  check(raw && typeof raw === 'object' && !Array.isArray(raw))
  return raw as Record<string, unknown>
}
export function text(value: unknown) {
  check(typeof value === 'string')
  return value
}
export function block(raw: unknown) {
  const r = record(raw)
  const number = hexInt(text(r.number))
  const at = hexInt(text(r.timestamp))
  const id = hash(text(r.hash))
  const parent = hash(text(r.parentHash))
  check(number > 0 && at > 0 && BigInt(id) && BigInt(parent) && id !== parent)
  return { number, at, id, parent }
}
export function validateSale(wallet: string, sale: Sale) {
  check(sale.side === 'SELL')
  check(BigInt(address(wallet)) && BigInt(hash(sale.hash)))
  check(BigInt(hash(text(sale.condition))) && atoms(sale.token, false))
  integer(sale.at, 1)
  integer(sale.size, 1)
  check(integer(sale.price) <= unit)
}
const venues = ['v2', 'negV2', 'v3'] as const
const registry = (['ctf', 'manager', ...venues] as const).map((kind) => ({
  kind,
  address: candidates[kind],
}))
type Anchor = { height: number; id: string; at: number }
function log(raw: unknown, anchor: Anchor) {
  const row = record(raw) as Log & { blockTimestamp?: string }
  check(
    (row.removed === false || row.removed === undefined) &&
      row.blockHash === anchor.id &&
      hexInt(row.blockNumber) === anchor.height &&
      (row.blockTimestamp === undefined || hexInt(row.blockTimestamp) === anchor.at) &&
      Array.isArray(row.topics) &&
      row.topics.length <= 4 &&
      typeof row.data === 'string' &&
      /^0x(?:[0-9a-f]{2})*$/.test(row.data),
  )
  return {
    tx: hash(row.transactionHash),
    txIndex: hexInt(row.transactionIndex),
    index: hexInt(row.logIndex),
    logIndex: row.logIndex,
    address: address(row.address),
    topics: row.topics.map(hash),
    data: row.data,
  }
}
const transfer = (l: ReturnType<typeof log>) =>
  l.topics[0] === topics.single || l.topics[0] === topics.batch

// A movement alone could be a redemption, transfer or merge. Require a
// unique matching wallet-owned order and outgoing leg in a successful receipt.
export function bindReceipt(wallet: string, sale: Sale, raw: unknown) {
  validateSale(wallet, sale)
  const r = record(raw) as RpcReceipt
  const height = hexInt(r.blockNumber)
  const id = hash(r.blockHash)
  const txIndex = hexInt(r.transactionIndex)
  check(
    height > 1 &&
      BigInt(id) &&
      r.transactionHash === sale.hash &&
      hexInt(r.status) === 1 &&
      Array.isArray(r.logs) &&
      r.logs.length <= 1024,
  )
  const anchor = { height, id, at: sale.at }
  let last = -1
  const logs = r.logs.map((item) => {
    const entry = log(item, anchor)
    check(entry.tx === sale.hash && entry.txIndex === txIndex && entry.index > last)
    last = entry.index
    return entry
  })
  const selected = logs.filter((l) => transfer(l) || l.topics[0] === topics.orderV2)
  const { transfers, orders, unsupported } = decodeEvents(selected, registry)
  const sales = orders.filter((o) => o.maker === wallet && o.token === sale.token)
  const legs = transfers.filter((m) => m.asset === sale.token && (m.from === wallet || m.to === wallet))
  check(!unsupported.length && sales.length === 1 && legs.length === 1)
  const [order] = sales,
    [leg] = legs
  const venue = venues.find((v) => candidates[v] === order.contract)
  const issuer = venue === 'v3' ? 'manager' : 'ctf'
  check(
    venue &&
      leg.contract === candidates[issuer] &&
      leg.from === wallet &&
      leg.to !== wallet &&
      leg.quantity === String(sale.size) &&
      order.quantity === leg.quantity &&
      order.side === 'SELL' &&
      BigInt(order.fee) <= BigInt(order.gross),
  )
  if (issuer === 'manager') {
    const p = positionParts(sale.token)
    check(p.condition === sale.condition && p.outcome <= 1)
  }
  // The public price is reported to six places. Bound the difference to
  // half a price tick plus one cash atom, without changing the share count.
  const delta = BigInt(order.gross) * BigInt(unit) - BigInt(sale.price) * BigInt(sale.size)
  check(2n * (delta < 0n ? -delta : delta) <= BigInt(sale.size) + 2n * BigInt(unit))
  return { ...anchor, txIndex, venue, issuer, orderIndex: order.logIndex, logs } as const
}
type Bound = ReturnType<typeof bindReceipt>
export function uint(raw: unknown) {
  const value = text(raw)
  check(/^0x[0-9a-f]{64}$/.test(value))
  return BigInt(value)
}
// Both holder filters are checked against the block transaction list and
// against the sale receipt. An intrablock deposit changes the denominator;
// a later redemption must not. Reject issuer collisions and ambiguous order.
export function reconstruct(wallet: string, sale: Sale, bound: Bound, data: unknown[]) {
  const [head, previous, out, incoming, start, end, otherStart, otherEnd] = data
  const b = block(head),
    parent = block(previous)
  const txs = record(head).transactions
  check(
    b.number === bound.height &&
      b.id === bound.id &&
      b.at === sale.at &&
      parent.number + 1 === b.number &&
      parent.id === b.parent &&
      parent.at < b.at &&
      Array.isArray(txs) &&
      txs.length <= 4096 &&
      txs[bound.txIndex] === sale.hash &&
      new Set(txs.map(hash)).size === txs.length,
  )
  const account = '0x' + wallet.slice(2).padStart(64, '0')
  const byIndex = new Map<number, ReturnType<typeof log>>()
  for (const [index, raw] of [
    [2, out],
    [3, incoming],
  ] as const) {
    check(Array.isArray(raw) && raw.length < 256)
    let last = -1
    for (const item of raw) {
      const l = log(item, bound)
      check(transfer(l) && l.topics[index] === account && txs[l.txIndex] === l.tx && l.index > last)
      last = l.index
      const other = byIndex.get(l.index)
      if (other) check(canonical(l) === canonical(other) && l.topics[2] === l.topics[3])
      byIndex.set(l.index, l)
    }
  }
  const logs = [...byIndex.values()].sort((a, b) => a.index - b.index)
  check(logs.every((l, i) => !i || l.txIndex >= logs[i - 1].txIndex))
  const fromReceipt = bound.logs.filter(
    (l) => transfer(l) && (l.topics[2] === account || l.topics[3] === account),
  )
  check(canonical(fromReceipt) === canonical(logs.filter((l) => l.tx === sale.hash)))
  const { transfers, unsupported } = decodeEvents(logs, registry)
  check(!unsupported.length && uint(otherStart) === 0n && uint(otherEnd) === 0n)
  const opening = uint(start),
    closing = uint(end)
  let balance = opening,
    before: bigint | undefined
  for (const m of transfers) {
    if (m.asset !== sale.token) continue
    check(m.contract === candidates[bound.issuer])
    if (byIndex.get(m.logIndex)!.tx === sale.hash) {
      check(before === undefined && m.from === wallet && m.quantity === String(sale.size))
      before = balance
    }
    if (m.from === wallet) balance -= BigInt(m.quantity)
    check(balance >= 0n)
    if (m.to === wallet) balance += BigInt(m.quantity)
  }
  check(before !== undefined && before >= BigInt(sale.size) && balance === closing)
  return {
    sourceBefore: integer(Number(before), 1),
    blockAfter: integer(Number(closing)),
    opening: String(opening),
    logs,
    parent: parent.id,
  }
}
