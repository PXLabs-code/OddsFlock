import {
  abs,
  add,
  atoms,
  differences,
  exact,
  max,
  point,
  requireFact,
  subtract,
  unknown,
  type Bounds,
} from './amount'
import { allocate, gain, Inventory, sumCost, type Consumption } from './inventory'
import { isCash, type Audit, type Kind, type Mark } from './model'
import { markAt, type valueSnapshot } from './valuation'
import { legs, type reconcileTransactions } from './transactions'

type Checked = ReturnType<typeof reconcileTransactions>
type Valued = ReturnType<typeof valueSnapshot>
type Cost = bigint | null
type Realized = { trades: Cost; settlement: Cost; transformations: Cost; transferAdjustment: Cost }
const empty = (): Realized => ({
  trades: 0n,
  settlement: 0n,
  transformations: 0n,
  transferAdjustment: 0n,
})
export type Attribution = {
  tx: string
  index: number
  evidence: string
  considerationAsset: string | null
  at: number
  counterparty: string | null
  token: string
  quantity: bigint
  classification: string
  sourceCost: Cost
  averageCost: Cost
  paid: Cost
  fairValue: Cost
  platformCost: Cost
  carriedCost: Cost
  sources: Consumption[]
}
export type Execution = {
  tx: string
  at: number
  log: number
  side: 'BUY' | 'SELL'
  token: string
  quantity: bigint
  gross: bigint
  fee: bigint
  basis: Cost
  realized: Cost
}

export function replay(
  a: Audit,
  opening: Valued,
  closing: Valued,
  checked: Checked,
  marks: Map<string, Mark>,
) {
  const balances = new Map(opening.balances)
  const inventory = new Inventory(a.wallet, a.opening.balances, a.start)
  const historical = inventory.totals()
  // Already resolved at the opening boundary: carry the claim, not the
  // pre-resolution basis. Redemption in this period cannot realize it again.
  for (const p of opening.prices)
    if (p.method === 'PAYOUT') {
      inventory.take(p.token, p.quantity)
      inventory.buy(p.token, p.quantity, point(p.value)!, a.start, p.evidence!)
    }
  const initial = inventory.totals()
  const realized = empty(),
    weighted = empty()
  const totals = new Map<Kind, { count: number; cash: bigint; gross: bigint; fee: bigint }>()
  const settled = new Set<string>()
  const transfers: Attribution[] = []
  const executions: Execution[] = []
  const cashTransfers: {
    tx: string
    index: number
    evidence: string
    at: number
    counterparty: string | null
    asset: string
    gross: bigint
    fee: bigint
  }[] = []
  const income = { liquidity: 0n, referral: 0n, interest: 0n, airdrop: 0n, other: 0n }
  const rebates = { refund: 0n, maker: 0n, taker: 0n }
  let externalCashIn = 0n,
    externalCashOut = 0n,
    externalIn = 0n,
    externalOut = 0n,
    unknownFlow = false
  let fees = 0n,
    otherCosts = 0n,
    rawCash = 0n,
    unknownCosts = historical.missing,
    largestTrade = 0n,
    volume = 0n
  let coveredCosts = historical.lots.length - historical.missing,
    neededCosts = historical.lots.length
  const issues = checked.gaps
  if (historical.missing) issues.add('OPENING_BASIS')
  for (const [asset, n] of checked.rawChanges) if (isCash(asset)) rawCash += n
  const record = (key: keyof Realized, cost: Cost, average: Cost, proceeds: bigint) => {
    realized[key] = sumCost(realized[key], gain(proceeds, cost))
    weighted[key] = sumCost(weighted[key], gain(proceeds, average))
  }
  const settlements: {
    token: string
    at: number
    block: number
    quantity: bigint
    payout: bigint
    evidence: string
  }[] = []
  const explicit = new Set(
    checked.events.filter((x) => x.entry.type === 'SETTLEMENT').map((x) => x.entry.token),
  )
  const implicit = [...marks]
    .flatMap(([token, m]) => {
      const resolution = m.resolutions
        ?.filter(
          (s) =>
            s.block.number > a.opening.block.number &&
            s.block.number <= a.closing.block.number &&
            s.block.at > a.start &&
            s.block.at <= a.end,
        )
        .sort((x, y) => x.block.number - y.block.number)[0]
      return !resolution || explicit.has(token) ? [] : [{ token, b: resolution.block }]
    })
    .sort((x, y) => x.b.number - y.b.number)
  let nextSettlement = 0
  function recognize(token: string, b: Audit['receipts'][number]['block']) {
    const q = inventory.size(token)
    requireFact(!settled.has(token) && q > 0n, 'DUPLICATE_SETTLEMENT')
    const valuation = markAt(token, q, b, b.at, marks.get(token))
    const match = marks
      .get(token)
      ?.resolutions?.some(
        (x) => x.block.hash === b.hash && x.block.number === b.number && x.block.at === b.at,
      )
    requireFact(valuation.method === 'PAYOUT' && match, 'UNPROVEN_SETTLEMENT')
    const basis = inventory.take(token, q)
    const paid = point(valuation.value)!
    record('settlement', basis.cost, basis.average, paid)
    inventory.buy(token, q, paid, b.at, valuation.evidence!)
    settled.add(token)
    settlements.push({
      token,
      at: b.at,
      block: b.number,
      quantity: q,
      payout: paid,
      evidence: valuation.evidence!,
    })
  }
  function recognizeThrough(height: number) {
    while (nextSettlement < implicit.length && implicit[nextSettlement].b.number <= height) {
      const { token, b } = implicit[nextSettlement++]
      if (inventory.size(token)) recognize(token, b)
    }
  }
  for (const { entry: e, receipt: r } of checked.events) {
    recognizeThrough(r.block.number - 1)
    const { gross, net, fee, cash, tokens, incoming, outgoing } = legs(e)
    const at = r.block.at
    const total = totals.get(e.type) ?? { count: 0, cash: 0n, gross: 0n, fee: 0n }
    total.count++
    total.cash += net
    total.gross += gross
    total.fee += fee
    totals.set(e.type, total)
    fees += fee
    if (e.type !== 'COLLATERAL_MIGRATION') requireFact(cash.length <= 1, 'CASH_LEGS')
    requireFact(!fee || cash.length > 0, 'FEE_WITHOUT_DEBIT')
    for (const l of e.legs) {
      add(balances, l.asset, atoms(l.delta))
      requireFact(balances.get(l.asset)! >= 0n, isCash(l.asset) ? 'NEGATIVE_CASH' : 'NEGATIVE_POSITION')
    }
    if (e.type === 'UNKNOWN') {
      issues.add('UNCLASSIFIED_CHANGE')
      unknownFlow = true
    }
    let cost: Cost = 0n,
      average: Cost = 0n
    const traces: Consumption[] = []
    for (const { token, q } of outgoing) {
      const used = inventory.take(token, -q)
      cost = sumCost(cost, used.cost)
      average = sumCost(average, used.average)
      traces.push(...used.sources)
      neededCosts++
      if (used.cost !== null) coveredCosts++
      else issues.add('UNRESOLVED_COST')
    }
    function acquire(basis: Cost, avg: Cost = basis) {
      const amounts = incoming.map((t) => t.q)
      const fifo = allocate(basis, amounts),
        avgCosts = allocate(avg, amounts),
        splitFees = allocate(fee, amounts)
      for (const [i, p] of incoming.entries()) {
        neededCosts++
        if (fifo[i] !== null) coveredCosts++
        else {
          issues.add('UNRESOLVED_COST')
          unknownCosts++
        }
        inventory.buy(p.token, p.q, fifo[i], at, e.evidence, splitFees[i]!, avgCosts[i], {
          tx: r.tx,
          index: e.index,
          kind: e.type,
          ...(e.orderLog !== undefined && { orderLog: e.orderLog }),
        })
      }
    }
    const noTokens = () => requireFact(!tokens.length, 'UNEXPECTED_POSITION')
    if (['DEPOSIT', 'CASH_IN', 'WITHDRAW', 'CASH_OUT'].includes(e.type)) {
      const leg = e.legs.find((l) => isCash(l.asset))
      requireFact(leg, 'CASH_ASSET')
      cashTransfers.push({
        tx: r.tx,
        index: e.index,
        evidence: e.evidence,
        at,
        counterparty: e.counterparty ?? null,
        asset: leg.asset,
        gross,
        fee,
      })
    }
    switch (e.type) {
      case 'DEPOSIT':
      case 'CASH_IN':
        noTokens()
        requireFact(net > 0n && gross > 0n, 'CASH_DIRECTION')
        externalCashIn += gross
        break
      case 'WITHDRAW':
      case 'CASH_OUT':
        noTokens()
        requireFact(gross < 0n, 'CASH_DIRECTION')
        externalCashOut -= gross
        break
      case 'BUY':
      case 'SELL':
        if (e.type === 'BUY') acquire(-gross)
        else record('trades', cost, average, gross)
        if (!e.aggregate && e.orderLog !== undefined) {
          executions.push({
            tx: r.tx,
            at,
            log: e.orderLog,
            side: e.type,
            token: tokens[0].token,
            quantity: abs(tokens[0].q),
            gross: abs(gross),
            fee,
            basis: e.type === 'BUY' ? -gross : cost,
            realized: e.type === 'SELL' ? gain(net, cost) : null,
          })
        }
        largestTrade = max(largestTrade, abs(gross))
        volume += abs(gross)
        break
      case 'POSITION_IN':
      case 'POSITION_OUT': {
        const receive = e.type === 'POSITION_IN',
          t = e.transfer
        requireFact(
          tokens.length === 1 && (receive ? incoming : outgoing).length === 1,
          'TRANSFER_DIRECTION',
        )
        const { token, q } = tokens[0]
        const fair =
          t?.fairValue !== undefined && t.fairEvidence && t.fairAt === at
            ? atoms(t.fairValue, false)
            : null
        const amount = (x?: string) => (x === undefined ? null : atoms(x, false))
        requireFact(fair === null || fair <= abs(q), 'TRANSFER_FAIR_RANGE')
        const paid = amount(t?.paid)
        const acquisition = t?.classification === 'consideration'
        const classification = t?.classification ?? 'unknown'
        if (!e.counterparty || e.counterparty === a.wallet) issues.add('COUNTERPARTY_UNPROVEN')
        if (acquisition) {
          requireFact(
            paid !== null && paid > 0n && gross === (receive ? -paid : paid),
            'TRANSFER_CONSIDERATION',
          )
          if (receive) acquire(paid)
          else record('trades', cost, average, paid)
        } else {
          if (
            !t ||
            (classification !== 'internal' && classification !== 'external') ||
            gross ||
            paid ||
            (classification === 'internal' && !t.ownershipEvidence)
          ) {
            issues.add('TRANSFER_ATTRIBUTION')
            unknownFlow = true
          }
          if (fair === null) {
            unknownFlow = true
            issues.add('TRANSFER_VALUE')
          }
          // Standalone NAV excludes injections at the transfer-time mark.
          // Source basis is separate and never deducted from this NAV.
          if (receive) {
            acquire(fair)
            if (fair !== null) externalIn += fair
          } else if (fair !== null) {
            externalOut += fair
            record('transferAdjustment', cost, average, fair)
          } else {
            realized.transferAdjustment = weighted.transferAdjustment = null
          }
        }
        transfers.push({
          tx: r.tx,
          index: e.index,
          evidence: e.evidence,
          considerationAsset: acquisition ? (e.legs.find((l) => isCash(l.asset))?.asset ?? null) : null,
          at,
          counterparty: e.counterparty ?? null,
          token,
          quantity: q,
          classification,
          sourceCost: receive ? amount(t?.sourceCost) : cost,
          averageCost: receive ? null : average,
          fairValue: fair,
          paid,
          platformCost: amount(t?.platformCost),
          carriedCost: amount(t?.carriedCost),
          sources: traces,
        })
        break
      }
      case 'SPLIT':
        requireFact(
          gross < 0n && incoming.length >= 2 && !outgoing.length && incoming.every((t) => t.q === -gross),
          'INVALID_SPLIT',
        )
        acquire(-gross)
        break
      case 'MERGE':
        requireFact(
          gross > 0n && !incoming.length && outgoing.length >= 2 && outgoing.every((t) => -t.q === gross),
          'INVALID_MERGE',
        )
        record('transformations', cost, average, gross)
        break
      case 'DIRECTIONAL_SPLIT':
      case 'THRESHOLD_COMPOSE':
      case 'THRESHOLD_DECOMPOSE':
      case 'CONVERSION':
      case 'DIRECTIONAL_MERGE':
      case 'CONTRACT_MIGRATION': {
        if (e.type === 'CONTRACT_MIGRATION')
          requireFact(
            outgoing.length === 1 &&
              incoming.length === 1 &&
              -outgoing[0].q === incoming[0].q &&
              gross === 0n,
            'MIGRATION_RATIO',
          )
        if (e.type === 'DIRECTIONAL_SPLIT')
          requireFact(gross < 0n && incoming.length >= 2, 'DIRECTIONAL_SPLIT')
        if (e.type === 'THRESHOLD_COMPOSE' || e.type === 'THRESHOLD_DECOMPOSE')
          requireFact(!gross && incoming.length, 'THRESHOLD_EXCHANGE')
        requireFact(outgoing.length && (incoming.length || gross >= 0n), 'INVALID_CONVERSION')
        if (!incoming.length) record('transformations', cost, average, gross)
        else {
          // Carry basis through a conversion. Recognize any proceeds in
          // excess of it once; the residual new inventory never goes negative.
          const carry = (value: Cost) => (value === null ? null : max(0n, value - gross))
          const converted = carry(cost),
            avgConverted = carry(average)
          realized.transformations = sumCost(
            realized.transformations,
            cost === null ? null : max(0n, gross - cost),
          )
          weighted.transformations = sumCost(
            weighted.transformations,
            average === null ? null : max(0n, gross - average),
          )
          acquire(converted, avgConverted)
        }
        break
      }
      case 'COLLATERAL_MIGRATION':
        noTokens()
        requireFact(cash.length >= 2 && gross === 0n, 'COLLATERAL_PARITY')
        break
      case 'SETTLEMENT': {
        noTokens()
        const token = e.token
        requireFact(token && !cash.length, 'DUPLICATE_SETTLEMENT')
        recognize(token, r.block)
        break
      }
      case 'REDEEM': {
        requireFact(!incoming.length && outgoing.length && gross >= 0n, 'INVALID_REDEMPTION')
        let expected = 0n,
          proven = true
        for (const l of outgoing) {
          const claim = markAt(l.token, -l.q, r.block, at, marks.get(l.token))
          if (claim.method !== 'PAYOUT') proven = false
          else expected += point(claim.value)!
        }
        if (!proven) issues.add('MISSING_PAYOUT')
        else requireFact(expected === gross, 'PAYOUT_MISMATCH')
        record('settlement', cost, average, gross)
        break
      }
      case 'FEE':
        noTokens()
        requireFact(gross === 0n && fee > 0n, 'FEE_MISMATCH')
        break
      case 'TRADING_COST':
        noTokens()
        requireFact(gross < 0n, 'COST_DIRECTION')
        otherCosts -= gross
        break
      case 'FEE_REFUND':
      case 'MAKER_REBATE':
      case 'TAKER_REBATE':
        noTokens()
        requireFact(gross > 0n, 'REBATE_DIRECTION')
        rebates[e.type === 'FEE_REFUND' ? 'refund' : e.type === 'MAKER_REBATE' ? 'maker' : 'taker'] +=
          gross
        break
      case 'LIQUIDITY_REWARD':
      case 'REFERRAL_REWARD':
      case 'INTEREST':
      case 'AIRDROP':
      case 'OTHER_INCOME': {
        const key = {
          LIQUIDITY_REWARD: 'liquidity',
          REFERRAL_REWARD: 'referral',
          INTEREST: 'interest',
          AIRDROP: 'airdrop',
          OTHER_INCOME: 'other',
        } as const
        requireFact(
          !outgoing.length && gross >= 0n && (gross > 0n || incoming.length),
          'INCOME_DIRECTION',
        )
        income[key[e.type]] += gross
        if (incoming.length) {
          if (
            e.transfer?.fairAt !== at ||
            !e.transfer.fairEvidence ||
            e.transfer.fairValue === undefined
          ) {
            issues.add('NONCASH_INCOME_VALUE')
            acquire(null)
          } else {
            const fair = atoms(e.transfer.fairValue, false)
            income[key[e.type]] += fair
            acquire(fair)
          }
        }
        break
      }
      case 'UNKNOWN':
        acquire(null)
        break
    }
  }
  recognizeThrough(a.closing.block.number)
  const final = inventory.totals()
  const diff = differences(balances, closing.balances)
  const externalCash = externalCashIn - externalCashOut
  const external = unknownFlow ? unknown() : exact(externalCash + externalIn - externalOut)
  const other = closing.other - opening.other
  if (other) issues.add('OTHER_NAV_CHANGE')
  const nav = subtract(subtract(closing.nav, opening.nav), external)
  const positionChange = subtract(closing.assets, opening.assets)
  const cashFlow = subtract(positionChange, subtract(external, exact(rawCash + other)))
  const nonTrade = Object.values(income).reduce((v, n) => v + n, 0n)
  const refunds = Object.values(rebates).reduce((v, n) => v + n, 0n)
  function byCost(result: Realized, begin: Cost, end: Cost) {
    const sum = Object.values(result).reduce<Cost>(sumCost, 0n)
    const unrealizedStart = begin === null ? unknown() : subtract(opening.assets, exact(begin))
    const unrealizedEnd = end === null ? unknown() : subtract(closing.assets, exact(end))
    const change = subtract(unrealizedEnd, unrealizedStart)
    const trading: Bounds =
      sum === null ? unknown() : subtract(change, exact(fees + otherCosts - refunds - sum))
    return {
      realized: result,
      unrealizedStart,
      unrealizedEnd,
      change,
      trading,
      economic: subtract(trading, exact(-nonTrade - other)),
    }
  }
  return {
    nav,
    cashFlow,
    fifo: byCost(realized, initial.basis, final.basis),
    movingAverage: byCost(weighted, initial.average, final.average),
    external,
    unknownFlow,
    externalCashIn,
    externalCashOut,
    externalIn,
    externalOut,
    fees,
    otherCosts,
    rebates,
    income,
    nonTrade,
    assetDifferences: diff,
    cashDifference: closing.cash - opening.cash - rawCash,
    openingBasis: initial.basis,
    closingBasis: final.basis,
    closingLots: final.lots,
    closingAverageCosts: final.averageCosts,
    costs: { covered: coveredCosts, needed: neededCosts, unknown: unknownCosts },
    transfers,
    cashTransfers,
    settlements,
    executions,
    totals: Object.fromEntries(totals),
    rawCash,
    largestTrade,
    volume,
  }
}
