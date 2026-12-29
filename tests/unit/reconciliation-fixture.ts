// Synthetic vectors only. This verifier is deliberately local to unit tests.
import assert from 'node:assert/strict'
import { abs, add, atoms, decimal, SCALE } from '@/features/reconciliation/amount'
import {
  type Audit,
  type Receipt,
  type Entry,
  type Kind,
  type Snapshot,
  isCash,
} from '@/features/reconciliation/model'
import { legs } from '@/features/reconciliation/transactions'
import { verify } from '@/features/reconciliation/verify'

export const id = (n: number | bigint) => '0x' + n.toString(16).padStart(64, '0')
export const addr = (n: number) => '0x' + n.toString(16).padStart(40, '0')
export const begin = 1_800_000_000
export const end = begin + 86400
export const cash = 'pUSD'
export const micro = (n: number | string) => decimal(String(n))
export const str = (n: number | string) => String(micro(n))
export const proof = (ref: string) => ref.startsWith('fixture-')
const evidence = 'fixture-known'
export function account(
  initial: Record<string, number | string> = {},
  costs: Record<string, number | string> = {},
  wallet = addr(1),
) {
  const snapshot = (n: number, at: number): Snapshot => ({
    block: { number: n, at, nextAt: at + 1, hash: id(n), evidence },
    inventoryEvidence: evidence,
    otherAssets: '0',
    liabilities: '0',
    balances: [],
  })
  const a: Audit = {
    wallet,
    period: 'day',
    chainId: 137,
    start: begin,
    end,
    opening: snapshot(1, begin),
    closing: snapshot(86401, end),
    marks: [],
    groups: [],
    activity: [],
    official: [],
    receipts: [],
    evidence: {
      history: evidence,
      pagination: evidence,
      contracts: evidence,
      finality: evidence,
      independent: 'fixture-independent',
      fees: evidence,
      transfers: evidence,
      cashParity: evidence,
      activity: evidence,
    },
  }
  const balances = new Map<string, bigint>()
  for (const [asset, size] of Object.entries(initial)) {
    const quantity = str(size)
    a.opening.balances.push({
      asset,
      quantity,
      ...(asset in costs && {
        lots: [{ quantity, cost: str(costs[asset]), evidence, acquiredAt: begin - 1000 }],
      }),
    })
    balances.set(asset, atoms(quantity))
  }
  function close() {
    a.closing.balances = [...balances.entries()]
      .filter(([, n]) => n !== 0n)
      .map(([asset, n]) => ({ asset, quantity: String(n) }))
  }
  close()
  function receipt(i: number): Receipt {
    return {
      tx: id(100000 + i),
      block: { at: begin + i, number: 1 + i, hash: id(1 + i) },
      transactionIndex: 0,
      evidence,
      orders: [],
      transfers: [],
      entries: [],
    }
  }
  function entry(
    type: Kind,
    delta: Record<string, string | number>,
    extra: Partial<Entry> = {},
    i = a.receipts.length + 1,
  ) {
    let r = a.receipts.find((t) => t.block.number === i + 1)
    if (!r) {
      r = receipt(i)
      a.receipts.push(r)
    }
    const e: Entry = {
      type,
      fee: '0',
      evidence,
      index: r.entries.length,
      legs: Object.entries(delta).map(([asset, q]) => ({ asset, delta: str(q) })),
      ...extra,
    }
    r.entries.push(e)
    for (const l of e.legs) {
      const n = atoms(l.delta)
      add(balances, l.asset, n)
      const other = e.counterparty ?? addr(20)
      r.transfers.push({
        logIndex: r.transfers.length,
        subIndex: 0,
        contract: addr(isCash(l.asset) ? 10 : 11),
        from: n < 0n ? wallet : other,
        to: n > 0n ? wallet : other,
        asset: l.asset,
        quantity: String(abs(n)),
      })
    }
    if (type === 'BUY' || type === 'SELL') {
      const { tokens, gross } = legs(e)
      const { token, q } = tokens[0],
        size = abs(q)
      const logIndex = 1000 + r.orders.length
      e.orderLog = logIndex
      e.condition = id(BigInt.asUintN(256, BigInt(token) + 10n))
      e.price = String((abs(gross) * SCALE) / size)
      r.orders.push({
        contract: addr(23),
        orderHash: id(logIndex + 900),
        maker: wallet,
        taker: addr(20),
        side: type,
        token,
        quantity: String(size),
        gross: String(abs(gross)),
        fee: e.fee,
        logIndex,
        fillIndex: 0,
        feeAsset: cash,
      })
      a.activity.push({
        tx: r.tx,
        token,
        at: r.block.at,
        quantity: String(size),
        side: type,
        price: e.price,
        condition: e.condition,
        amount: String(abs(gross)),
      })
    }
    close()
    return r
  }
  function mark(token: string, p: string, at = end) {
    const m = a.marks.find((t) => t.token === token) ?? { token }
    if (!a.marks.includes(m)) a.marks.push(m)
    ;(m.quotes ??= []).push({
      at,
      bucketEnd: at,
      granularity: 1,
      source: 'fixture',
      evidence,
      last: str(p),
      method: 'last',
      liquidity: str('100000000000000000000'),
    })
  }
  function settle(token: string, n: number, d = 1, i = 200) {
    a.marks.push({
      token,
      resolutions: [{ numerator: String(n), denominator: String(d), block: receipt(i).block, evidence }],
    })
  }
  const result = () => verify(a, end + 100, proof)
  const report = () => {
    const x = result()
    assert.ok('ledger' in x, x.reasons.join(','))
    return x
  }
  const amount = (expected: number | string) => {
    const r = report()
    assert.equal(r.status, 'VERIFIED', r.reasons.join(','))
    for (const b of [
      r.ledger.nav,
      r.ledger.cashFlow,
      r.ledger.fifo.economic,
      r.ledger.movingAverage.economic,
    ]) {
      assert.deepEqual(b, { low: micro(expected), high: micro(expected) })
    }
    assert.equal(r.metrics.economic.value, micro(expected))
    assert.equal(r.ledger.cashDifference, 0n)
    return r
  }
  return { a, entry, mark, settle, report, amount, result }
}
