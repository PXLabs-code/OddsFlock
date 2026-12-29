import {
  abs,
  add,
  address,
  atoms,
  canonical,
  differences,
  hash,
  integer,
  requireFact,
  SCALE,
} from './amount'
import {
  isCash,
  isToken,
  kinds,
  movementKey,
  type Audit,
  type BuyObservation,
  type Entry,
  type Order,
  type Receipt,
} from './model'

export function legs(entry: Entry) {
  const cash: bigint[] = []
  const tokens: { token: string; q: bigint }[] = []
  const assets = new Set<string>()
  for (const l of entry.legs) {
    const delta = atoms(l.delta)
    requireFact(delta !== 0n && !assets.has(l.asset), 'DUPLICATE_OR_ZERO_LEG')
    assets.add(l.asset)
    if (isCash(l.asset)) cash.push(delta)
    else {
      requireFact(isToken(l.asset), 'UNKNOWN_ASSET')
      tokens.push({ token: l.asset, q: delta })
    }
  }
  const net = cash.reduce((a, b) => a + b, 0n)
  const fee = atoms(entry.fee, false)
  return {
    net,
    gross: net + fee,
    fee,
    cash,
    tokens,
    incoming: tokens.filter((t) => t.q > 0n),
    outgoing: tokens.filter((t) => t.q < 0n),
  }
}

export function orderKey(tx: string, o: Order) {
  return [
    137,
    hash(tx),
    integer(o.logIndex),
    integer(o.fillIndex),
    hash(o.orderHash),
    address(o.maker),
    address(o.taker),
  ].join(':')
}
function totalsKey(tx: string, token: string, side: string) {
  return [tx, token, side].join('/')
}
type Totals = { size: bigint; amount: bigint; fee: bigint; count: number }
function accumulate(totals: Map<string, Totals>, key: string, size: bigint, amount: bigint, fee: bigint) {
  const total = totals.get(key) ?? { size: 0n, amount: 0n, fee: 0n, count: 0 }
  total.size += size
  total.amount += amount
  total.fee += fee
  total.count++
  totals.set(key, total)
}

// Repeated delivery of the same receipt is idempotent. Conflicting bytes
// or a second block at the same height require a canonical-chain recheck.
export function orderedReceipts(a: Audit) {
  const transactions = new Map<string, Receipt>()
  const blocks = new Map<number, string>([
    [a.opening.block.number, a.opening.block.hash],
    [a.closing.block.number, a.closing.block.hash],
  ])
  for (const r of a.receipts) {
    hash(r.tx)
    hash(r.block.hash)
    integer(r.transactionIndex)
    integer(r.block.number, a.opening.block.number + 1)
    integer(r.block.at, a.start + 1)
    requireFact(
      r.block.number <= a.closing.block.number &&
        r.block.at <= a.closing.block.at &&
        (r.block.number !== a.closing.block.number || r.block.at === a.closing.block.at) &&
        (r.block.number !== a.opening.block.number + 1 || r.block.at === a.opening.block.nextAt),
      'OUTSIDE_WINDOW',
    )
    requireFact(!blocks.has(r.block.number) || blocks.get(r.block.number) === r.block.hash, 'REORG')
    blocks.set(r.block.number, r.block.hash)
    const previous = transactions.get(r.tx)
    requireFact(!previous || canonical(previous) === canonical(r), 'CONFLICTING_RECEIPT')
    transactions.set(r.tx, r)
  }
  const receipts = [...transactions.values()].sort(
    (a, b) => a.block.number - b.block.number || a.transactionIndex - b.transactionIndex,
  )
  for (let i = 1; i < receipts.length; i++) {
    const r = receipts[i],
      prev = receipts[i - 1]
    requireFact(
      r.block.at >= prev.block.at &&
        (r.block.number !== prev.block.number ||
          (r.transactionIndex !== prev.transactionIndex && r.block.at === prev.block.at)),
      'BLOCK_ORDER',
    )
  }
  return receipts
}

export function reconcileTransactions(a: Audit, receipts: Receipt[]) {
  const rawChanges = new Map<string, bigint>()
  const gaps = new Set<string>(),
    risks = new Set<string>()
  const reported = new Map<string, Totals>(),
    trades = new Map<string, Totals>()
  const orderIds = new Set<string>()
  const observed = new Set<string>()
  const differencesByTx = []
  const grossDifferences = []
  const events = []
  const tradedAt = new Map<string, number>()
  const conditions = new Map<string, string>(),
    issuers = new Map<string, string>()
  // Match the multiset of executed quantities and gross payments even if
  // OrderFilled has no rounded API price. A missing memo only relaxes the
  // comparison of that single field. It cannot waive the whole fill.
  const details = new Map<string, Map<string, number>>()
  function condition(token: string, value: string) {
    hash(value)
    requireFact(!conditions.has(token) || conditions.get(token) === value, 'CONDITION_CONFLICT')
    conditions.set(token, value)
  }
  let publicBuys = 0n,
    publicCount = 0,
    collisions = 0
  let denominator = true
  const comparable = new Set<string>()
  for (const r of receipts) {
    const deltas = new Map<string, bigint>(),
      expected = new Map<string, bigint>()
    const peers = new Map<string, bigint>()
    const credited = new Map<string, bigint>(),
      expectedIn = new Map<string, bigint>()
    const separatedFees = new Map<string, bigint>()
    const entries = new Set<number>(),
      raw = new Set<string>(),
      logs = new Set<number>()
    const orders = new Map<number, Order>()
    let lastOrderLog = -1
    for (const m of r.transfers) {
      integer(m.logIndex)
      integer(m.subIndex)
      const id = movementKey(a.chainId, r.tx, m)
      address(m.contract)
      address(m.from)
      address(m.to)
      requireFact(!raw.has(id) && (isCash(m.asset) || isToken(m.asset)), 'INVALID_MOVEMENT')
      raw.add(id)
      logs.add(m.logIndex)
      const q = atoms(m.quantity, false)
      if (isToken(m.asset) && (m.from === a.wallet || m.to === a.wallet)) {
        const issuer = issuers.get(m.asset)
        requireFact(!issuer || issuer === m.contract, 'AMBIGUOUS_POSITION_CONTRACT')
        issuers.set(m.asset, m.contract)
      }
      if (m.from === a.wallet && m.to !== a.wallet) add(peers, ['out', m.asset, m.to].join('/'), q)
      if (m.to === a.wallet && m.from !== a.wallet) {
        add(peers, ['in', m.asset, m.from].join('/'), q)
        add(credited, m.asset, q)
      }
      if (m.from === a.wallet) add(deltas, m.asset, -q)
      if (m.to === a.wallet) add(deltas, m.asset, q)
    }
    if (!r.evidence) gaps.add('RECEIPT_EVIDENCE')
    for (const [asset, delta] of deltas) add(rawChanges, asset, delta)
    for (const o of r.orders) {
      address(o.contract)
      requireFact(
        atoms(o.quantity, false) > 0n &&
          atoms(o.gross, false) > 0n &&
          atoms(o.fee, false) >= 0n &&
          (isCash(o.feeAsset) || o.feeAsset === o.token),
        'ORDER_AMOUNTS',
      )
      const id = orderKey(r.tx, o)
      requireFact(
        !orderIds.has(id) &&
          !logs.has(o.logIndex) &&
          isToken(o.token) &&
          (o.side === 'BUY' || o.side === 'SELL'),
        'DUPLICATE_ORDER',
      )
      logs.add(o.logIndex)
      orderIds.add(id)
      // The opposing side can also have its own OrderFilled. Never book
      // the taker again from the maker's event.
      if (o.maker === a.wallet) orders.set(o.logIndex, o)
    }
    for (const e of [...r.entries].sort((a, b) => a.index - b.index)) {
      integer(e.index)
      requireFact(!entries.has(e.index) && kinds.includes(e.type), 'INVALID_ENTRY_ID')
      entries.add(e.index)
      if (!e.evidence) gaps.add('ENTRY_EVIDENCE')
      if (e.counterparty) address(e.counterparty)
      if (e.condition) hash(e.condition)
      if (e.outcome !== undefined) integer(e.outcome)
      if (e.price !== undefined) requireFact(atoms(e.price, false) <= SCALE, 'PRICE_RANGE')
      const { gross, fee, tokens, cash } = legs(e)
      for (const l of e.legs) {
        const delta = atoms(l.delta)
        add(expected, l.asset, delta)
        if (delta > 0n) add(expectedIn, l.asset, delta)
        if (isCash(l.asset) && gross > 0n && fee) add(separatedFees, l.asset, fee)
      }
      if (
        e.counterparty &&
        ['POSITION_IN', 'POSITION_OUT', 'CASH_IN', 'CASH_OUT', 'DEPOSIT', 'WITHDRAW'].includes(e.type)
      ) {
        const position = e.type.startsWith('POSITION')
        for (const l of e.legs) {
          const consideration =
            position && e.transfer?.classification === 'consideration' && isCash(l.asset)
          if (!consideration && position === isCash(l.asset)) continue
          const n = atoms(l.delta)
          const id = [n > 0n ? 'in' : 'out', l.asset, e.counterparty].join('/')
          const available = peers.get(id) ?? 0n
          // A separately logged fee may have another recipient. Only
          // attribute value actually seen moving between these two wallets.
          const used = isCash(l.asset) && fee && available === abs(gross) ? abs(gross) : abs(n)
          requireFact(available >= used && used > 0n, 'TRANSFER_COUNTERPARTY')
          peers.set(id, available - used)
        }
      }
      if (e.type === 'BUY' || e.type === 'SELL') {
        const buy = e.type === 'BUY'
        requireFact(
          tokens.length === 1 &&
            cash.length === 1 &&
            (buy ? tokens[0].q > 0n && gross < 0n : tokens[0].q < 0n && gross > 0n),
          'INVALID_TRADE',
        )
        const { token, q } = tokens[0]
        requireFact(abs(gross) <= abs(q) && (!e.token || e.token === token), 'TRADE_RANGE')
        if (e.condition) condition(token, e.condition)
        if (e.price !== undefined)
          requireFact(abs(abs(gross) * SCALE - atoms(e.price) * abs(q)) <= abs(q) + SCALE, 'TRADE_PRICE')
        const key = totalsKey(r.tx, token, e.type)
        requireFact(!e.aggregate || e.orderLog === undefined, 'MIXED_TRADE_ID')
        if (!e.aggregate) {
          const counts = details.get(key) ?? new Map<string, number>()
          const identity = [abs(q), abs(gross), e.price ?? '*'].join('/')
          counts.set(identity, (counts.get(identity) ?? 0) + 1)
          details.set(key, counts)
        }
        const order = e.orderLog === undefined ? undefined : orders.get(e.orderLog)
        if (!order) {
          // Exact totals may support a transaction-level account result.
          // Without an order ID no per-fill paper signal can be emitted.
          if (!e.aggregate || e.orderLog !== undefined) gaps.add('ORDER_MISSING')
          else risks.add('TX_AGGREGATE_ONLY')
        } else {
          requireFact(
            order.token === token &&
              order.side === e.type &&
              atoms(order.quantity, false) === abs(q) &&
              atoms(order.gross, false) === abs(gross) &&
              atoms(order.fee, false) === fee &&
              (!fee || e.legs.some((l) => isCash(l.asset) && l.asset === order.feeAsset)),
            'ORDER_MISMATCH',
          )
          requireFact(order.logIndex > lastOrderLog, 'ORDER_SEQUENCE')
          lastOrderLog = order.logIndex
          orders.delete(order.logIndex)
          comparable.add(orderKey(r.tx, order))
        }
        accumulate(trades, key, abs(q), abs(gross), fee)
        tradedAt.set(r.tx, r.block.at)
      } else if (e.orderLog !== undefined) throw Error('NON_TRADE_SIGNAL')
      events.push({ entry: e, receipt: r })
    }
    if (orders.size) gaps.add('UNATTRIBUTED_ORDER')
    const diff = differences(expected, deltas)
    if (diff.length) differencesByTx.push({ tx: r.tx, diff })
    // Equal net deltas are insufficient. Inbound plus net fixes outbound.
    // A credit can arrive gross followed by a separately logged fee.
    // All other compressed or unexplained round trips stay under review.
    const gross = differences(expectedIn, credited).filter(
      (d) => d.difference < 0n || d.difference !== (separatedFees.get(d.asset) ?? 0n),
    )
    if (gross.length) {
      grossDifferences.push({ tx: r.tx, diff: gross })
      gaps.add('UNRECONCILED_GROSS_MOVEMENTS')
    }
  }
  for (const row of a.activity) {
    requireFact(row.side === 'BUY' || row.side === 'SELL', 'ACTIVITY_SIDE')
    hash(row.tx)
    requireFact(
      isToken(row.token) && integer(row.at, a.start + 1) <= a.end && atoms(row.price, false) <= SCALE,
      'ACTIVITY_WINDOW',
    )
    condition(row.token, row.condition)
    const q = atoms(row.quantity, false)
    requireFact(q > 0n, 'ACTIVITY_QUANTITY')
    const id = observationKey(row)
    if (observed.has(id)) collisions++
    observed.add(id)
    if (row.side === 'BUY') publicCount++
    if (row.amount === null || !atoms(row.amount, false)) {
      denominator = false
      continue
    }
    const paid = atoms(row.amount, false)
    if (paid > q || abs(paid * SCALE - atoms(row.price, false) * q) > q + SCALE)
      risks.add('FILL_DETAIL_MISMATCH')
    if (row.side === 'BUY') publicBuys += paid
    if (tradedAt.get(row.tx) !== row.at) {
      denominator = false
      if (tradedAt.has(row.tx)) risks.add('ACTIVITY_TIME_MISMATCH')
    }
    const key = totalsKey(row.tx, row.token, row.side)
    const counts = details.get(key)
    if (counts) {
      // Consume an exact price first. Reordered API rows at the same second
      // must not be able to exhaust the only flexible occurrence.
      const requested = [q, paid, row.price].join('/')
      const identity = counts.has(requested) ? requested : [q, paid, '*'].join('/')
      const n = counts.get(identity) ?? 0
      if (n === 0) risks.add('FILL_DETAIL_MISMATCH')
      else if (n === 1) counts.delete(identity)
      else counts.set(identity, n - 1)
    }
    accumulate(reported, key, q, paid, 0n)
  }
  const unmatched = []
  for (const key of new Set([...reported.keys(), ...trades.keys()])) {
    const x = reported.get(key),
      y = trades.get(key)
    // Public buy notional must be tied to a distinct reconciliation policy.
    // A fee mismatch is not silently patched by changing the denominator.
    if (!x || !y || x.size !== y.size || x.amount !== y.amount) {
      unmatched.push({ key, reported: x ?? null, ledger: y ?? null })
      denominator = false
    }
  }
  if (collisions) risks.add('IDENTICAL_API_OBSERVATIONS')
  if ([...details.values()].some((set) => set.size > 0)) risks.add('FILL_DETAIL_MISMATCH')
  if (!denominator) risks.add('ACTIVITY_MISMATCH')
  const contradictory =
    !!a.evidence.activity &&
    (unmatched.some((item) => item.reported && item.ledger) ||
      risks.has('ACTIVITY_TIME_MISMATCH') ||
      (denominator && risks.has('FILL_DETAIL_MISMATCH')))
  return {
    events,
    rawChanges,
    gaps,
    risks,
    differencesByTx,
    grossDifferences,
    unmatched,
    comparable,
    collisions,
    publicBuys,
    publicCount,
    contradictory,
    denominator:
      denominator &&
      !risks.has('FILL_DETAIL_MISMATCH') &&
      !!a.evidence.activity &&
      !!a.evidence.pagination,
  }
}
export function observationKey(o: BuyObservation) {
  return [o.tx, o.token, o.at, o.side, o.price, o.quantity, o.condition, o.amount].join('/')
}
