// A transfer log is a candidate movement. It cannot by itself assign a price,
// a fee, an order or even the ownership of another account to this wallet.
import { readFileSync } from 'node:fs'
import { address, canonical, hash, integer, requireFact } from '@/features/reconciliation/amount'
import {
  candidates,
  decodeEvents,
  hexInt,
  topics,
  type EventFields,
} from '@/features/reconciliation/polygon'
import { header } from './chain'
import { digest, field, object } from './pages'
import { incident } from './xtx'

export const sourceDigest = '43434d5ecfbbc4c990597bb168ab8b2fb9918ad5cd75ba312e0d7daff3247155'
export function loadIncidentExcerpt() {
  const url = new URL('../../docs/reconciliation/evidence/public-cache-20261229.json', import.meta.url)
  const bytes = readFileSync(url, 'utf8').replaceAll('\r\n', '\n')
  requireFact(digest(bytes) === sourceDigest, 'FILL_SOURCE')
  const data = JSON.parse(
    bytes,
  ) as typeof import('../../docs/reconciliation/evidence/public-cache-20261229.json')
  const { wallet, start, end } = data.incident
  requireFact(
    wallet === incident.wallet && start === incident.start && end === incident.end,
    'FILL_SOURCE',
  )
  return data
}
export function fixedFills() {
  const { start, end, activity } = loadIncidentExcerpt().incident
  const { completeRows, incompleteRowId } = activity[0]
  return [...completeRows.map((r) => r.id), incompleteRowId].map((id, i) => {
    const [tx, token, side, time, size] = id.split('/')
    const at = integer(Number(time))
    requireFact(side === 'BUY' && at > start && at <= end, 'FILL_SOURCE')
    return {
      row: i + 1,
      tx: hash(tx),
      token,
      at,
      size,
      candidate: i === 0 ? 'manager' : 'ctf',
      reportedMicro: i === 2 ? null : String(completeRows[i].reportedAmount),
    }
  })
}
type Fill = ReturnType<typeof fixedFills>[number]
type Head = ReturnType<typeof header>
const contracts = (['pUSD', 'USDC.e', 'USDC', 'ctf', 'manager'] as const).map((kind) => ({
  kind,
  address: candidates[kind],
}))
const who = '0x' + incident.wallet.slice(2).padStart(64, '0')
const nonzero = (value: string) => !/^0x0+$/.test(hash(value))

export function checkedHead(raw: unknown) {
  const b = header(raw)
  requireFact(b.number > 0 && nonzero(b.hash) && nonzero(b.parent) && b.hash !== b.parent, 'FILL_HEADER')
  return b
}

// The only height an RPC response can select is the block of the requested
// transaction. It must be no newer than the provider's finalized head.
export function receiptHeight(raw: unknown, fill: Fill, final: Head) {
  const r = object(raw)
  requireFact(r.transactionHash === fill.tx && nonzero(field(r.blockHash)), 'FILL_RECEIPT')
  const height = hexInt(field(r.blockNumber))
  requireFact(height > 0 && height < final.number, 'FILL_FINALITY')
  requireFact(hexInt(field(r.status)) === 1, 'FILL_STATUS')
  return height
}

export function inspectFill(raw: unknown, block: unknown, fill: Fill, final: Head) {
  const r = object(raw)
  const height = receiptHeight(r, fill, final)
  const b = checkedHead(block)
  const index = hexInt(field(r.transactionIndex))
  const txs = object(block).transactions
  requireFact(
    b.number === height &&
      b.hash === r.blockHash &&
      b.at < final.at &&
      b.hash !== final.hash &&
      (height + 1 !== final.number || final.parent === b.hash) &&
      Array.isArray(txs) &&
      txs[index] === fill.tx &&
      txs.lastIndexOf(fill.tx) === txs.indexOf(fill.tx),
    'FILL_BLOCK',
  )
  requireFact(b.at > incident.start && b.at <= incident.end, 'FILL_WINDOW')
  requireFact(Array.isArray(r.logs), 'FILL_LOG')
  let prior = -1
  const logs = r.logs.map((rawLog): EventFields => {
    const l = object(rawLog)
    const i = hexInt(field(l.logIndex))
    requireFact(
      (l.removed === undefined || l.removed === false) &&
        l.transactionHash === fill.tx &&
        l.blockHash === b.hash &&
        hexInt(field(l.blockNumber)) === height &&
        hexInt(field(l.transactionIndex)) === index &&
        (l.blockTimestamp === undefined || hexInt(field(l.blockTimestamp)) === b.at) &&
        i > prior &&
        Array.isArray(l.topics) &&
        l.topics.length <= 4 &&
        typeof l.data === 'string' &&
        /^0x[0-9a-f]*$/.test(l.data) &&
        l.data.length % 2 === 0,
      'FILL_LOG',
    )
    prior = i
    return {
      logIndex: l.logIndex as string,
      address: address(field(l.address).toLowerCase()),
      topics: l.topics.map((t) => hash(field(t))),
      data: l.data,
    }
  })
  // Decode just the known transfer signatures. Hash *all* logs, including
  // unrelated and unknown contracts, for a stricter comparison of the nodes.
  let unknownTransfers = 0
  const selected = logs.filter((l) => {
    const [sig] = l.topics
    const cash = sig === topics.transfer
    if (!cash && sig !== topics.single && sig !== topics.batch) return false
    const c = contracts.find((t) => t.address === l.address)
    if (c && cash === (c.kind !== 'ctf' && c.kind !== 'manager')) return true
    if (l.topics.slice(cash ? 1 : 2, cash ? 3 : 4).includes(who)) unknownTransfers++
    return false
  })
  const { transfers } = decodeEvents(selected, contracts)
  const legs = transfers
    .filter((t) => t.from === incident.wallet || t.to === incident.wallet)
    .map((t) => {
      const kind = contracts.find((c) => c.address === t.contract)!.kind
      const direction = t.from === t.to ? 'SELF' : t.to === incident.wallet ? 'IN' : 'OUT'
      const position = kind === 'manager' || kind === 'ctf'
      const asset = !position ? kind : t.asset === fill.token ? 'TARGET' : 'OTHER'
      return { logIndex: t.logIndex, subIndex: t.subIndex, kind, direction, asset, atoms: t.quantity }
    })
  const position = legs.filter((l) => l.asset === 'TARGET')
  const exact = position.filter(
    (l) => l.kind === fill.candidate && l.direction === 'IN' && l.atoms === fill.size,
  )
  const timeMatches = b.at === fill.at
  // No pairing with cash legs is inferred. In particular the third reported
  // amount is unknown even when the receipt has one matching incoming leg.
  return {
    block: b,
    transactionIndex: index,
    logCount: logs.length,
    logDigest: digest(canonical(logs)),
    timeMatches,
    unknownTransfers,
    positionLegs: position.length,
    exactIncoming: exact.length,
    legCount: legs.length,
    legs: legs.slice(0, 64),
    omitted: Math.max(0, legs.length - 64),
    legDigest: digest(canonical(legs)),
    consistent: timeMatches && !unknownTransfers && position.length === 1 && exact.length === 1,
  }
}
