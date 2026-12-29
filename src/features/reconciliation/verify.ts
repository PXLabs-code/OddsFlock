import {
  abs,
  address,
  atoms,
  canonical,
  hash,
  integer,
  point,
  requireFact,
  SCALE,
  type Bounds,
} from './amount'
import { orderedReceipts, reconcileTransactions } from './transactions'
import { isToken, version, type Audit, type Block, type OfficialComparison, type Status } from './model'
import { valueSnapshot } from './valuation'
import { replay } from './ledger'
import { exposure } from './exposure'

// References are resolved in a separate, read-only evidence store by the
// trusted local job. An input JSON flag cannot self-certify a result.
export type EvidenceCheck = (ref: string, purpose: string) => boolean
const noEvidence: EvidenceCheck = () => false
const days = { day: 1, week: 7, month: 30, all: 0 }
const mandatory = [
  'history',
  'pagination',
  'contracts',
  'finality',
  'independent',
  'fees',
  'transfers',
  'cashParity',
] as const
const zeroWallet = '0x' + '0'.repeat(40)
export const freshFor = 3600 + 300
export const expiry = (period: Audit['period'], cutoff: number) =>
  cutoff + (period === 'all' ? 86400 + 300 : freshFor)

function differenceReason(a: Audit, o: OfficialComparison, scopeProven: boolean) {
  if (o.wallet !== a.wallet) return 'DIFFERENT_ADDRESS'
  if (o.start !== a.start || o.end !== a.end) return 'DIFFERENT_WINDOW'
  if (o.openingBlock !== a.opening.block.number || o.closingBlock !== a.closing.block.number)
    return 'DIFFERENT_BLOCKS'
  if (o.subject !== 'single-wallet' || !scopeProven) return 'WALLET_SCOPE_UNKNOWN'
  if (o.field === 'leaderboard' && a.period === 'all') return 'REALIZED_ONLY'
  // V2 trade_pnl explicitly backs out net charges and LP. Neither this
  // compatibility field nor a generic chart is our net trading result.
  if (o.field === 'trade_pnl') return 'GROSS_COMPATIBILITY_SERIES'
  if (o.field !== 'economic_pnl' && o.field !== 'leaderboard') return 'DIFFERENT_METRIC'
  if (
    o.scope !== 'account' ||
    o.rewards !== true ||
    o.fees !== true ||
    o.unrealized !== true ||
    o.externalIn !== false ||
    o.externalOut !== false
  )
    return 'ACCOUNTING_SCOPE_UNKNOWN'
  return null
}
function analyze(a: Audit, verifiedAt: number, check: EvidenceCheck) {
  requireFact(a.chainId === 137 && address(a.wallet) !== zeroWallet, 'WRONG_CHAIN_OR_WALLET')
  integer(a.start)
  integer(a.end, a.start + 1)
  integer(verifiedAt, a.end)
  requireFact(
    Object.hasOwn(days, a.period) &&
      (a.period === 'all' ? a.start === 0 : a.end - a.start === days[a.period] * 86400),
    'WINDOW',
  )
  for (const [anchor, at] of [
    [a.opening.block, a.start],
    [a.closing.block, a.end],
  ] as const) {
    integer(anchor.number)
    hash(anchor.hash)
    integer(anchor.at)
    integer(anchor.nextAt, at + 1)
    requireFact((anchor.at <= at || (at === 0 && anchor.number === 0)) && anchor.evidence, 'BOUNDARY')
  }
  requireFact(
    a.closing.block.number > a.opening.block.number &&
      a.closing.block.at >= a.opening.block.nextAt &&
      (a.period !== 'all' || a.opening.block.number === 0),
    'BLOCK_RANGE',
  )
  const marks = new Map(a.marks.map((m) => [m.token, m]))
  requireFact(marks.size === a.marks.length, 'DUPLICATE_MARK')
  const timeline = new Map<number, Block>()
  const hashes = new Map<string, number>()
  const register = (b: Block) => {
    const prev = timeline.get(integer(b.number)),
      height = hashes.get(hash(b.hash))
    integer(b.at)
    requireFact(
      (!prev || (b.hash === prev.hash && prev.at === b.at)) &&
        (height === undefined || height === b.number),
      'REORG',
    )
    timeline.set(b.number, b)
    hashes.set(b.hash, b.number)
  }
  register(a.opening.block)
  register(a.closing.block)
  for (const receipt of a.receipts) register(receipt.block)
  for (const m of a.marks) {
    requireFact(isToken(m.token), 'MARK_TOKEN')
    for (const r of m.resolutions ?? []) {
      if (r.block.number > a.closing.block.number) continue
      register(r.block)
      const n = atoms(r.numerator, false),
        d = atoms(r.denominator, false)
      requireFact(
        d > 0n &&
          n <= d &&
          r.block.at <= a.end &&
          (r.block.number <= a.opening.block.number || r.block.at >= a.opening.block.nextAt),
        'PAYOUT_TIMELINE',
      )
    }
  }
  let lastTime = 0
  for (const b of [...timeline.values()].sort((x, y) => x.number - y.number)) {
    requireFact(
      b.at >= lastTime && (b.number !== a.opening.block.number + 1 || b.at === a.opening.block.nextAt),
      'BLOCK_ORDER',
    )
    lastTime = b.at
  }
  const opening = valueSnapshot(a.opening, a.start, marks, a.groups)
  const closing = valueSnapshot(a.closing, a.end, marks, a.groups)
  const receipts = orderedReceipts(a)
  const checked = reconcileTransactions(a, receipts)
  const { gaps, risks } = checked
  const evidence = new Map<string, Set<string>>()
  function prove(ref: string | undefined, purpose: string, required = true) {
    if (!ref || !check(ref, purpose)) {
      if (required) gaps.add('PROOF_' + purpose.toUpperCase())
      return false
    }
    const set = evidence.get(purpose) ?? new Set()
    set.add(ref)
    evidence.set(purpose, set)
    return true
  }
  for (const name of mandatory) prove(a.evidence[name], name)
  const activity = prove(a.evidence.activity, 'activity', false)
  if (
    a.evidence.independent &&
    [a.evidence.history, a.evidence.contracts, a.evidence.activity].includes(a.evidence.independent)
  )
    gaps.add('SHARED_UPSTREAM')
  for (const side of [a.opening, a.closing]) {
    if (atoms(side.otherAssets, false) || atoms(side.liabilities, false))
      prove(side.inventoryEvidence, 'otherBalances')
    prove(side.block.evidence, 'snapshot')
    prove(side.inventoryEvidence, 'inventory')
  }
  for (const b of a.opening.balances) for (const lot of b.lots ?? []) prove(lot.evidence, 'cost')
  for (const r of receipts) {
    prove(r.evidence, 'receipt')
    for (const e of r.entries) {
      prove(e.evidence, 'entry')
      if (e.transfer?.fairEvidence) prove(e.transfer.fairEvidence, 'transferPrice')
      if (e.transfer?.ownershipEvidence) prove(e.transfer.ownershipEvidence, 'ownership')
    }
  }
  for (const m of a.marks)
    for (const r of m.resolutions ?? [])
      if (r.block.number <= a.closing.block.number) prove(r.evidence, 'payout')
  for (const v of [opening, closing]) {
    for (const p of v.prices) {
      if (p.evidence) prove(p.evidence, 'valuation')
      if (p.reason === 'STALE_PRICE' || p.reason === 'THIN_LIQUIDITY' || p.reason === 'UNRELIABLE_SPREAD')
        risks.add(p.reason)
    }
    for (const group of v.combinations) {
      prove(group.evidence, 'exclusive')
      if (group.gridEvidence) prove(group.gridEvidence, 'payoutGrid')
    }
  }
  const ledger = replay(a, opening, closing, checked, marks)
  const { nav, fifo, movingAverage, cashFlow, assetDifferences, cashDifference } = ledger
  const balanceError = !!(assetDifferences.length || cashDifference || checked.differencesByTx.length)
  if (balanceError) risks.add('BALANCE_MISMATCH')
  const equal = (x: Bounds, y: Bounds) => x.low === y.low && x.high === y.high
  const mismatch =
    !equal(nav, cashFlow) ||
    (!gaps.size && (!equal(nav, fifo.economic) || !equal(nav, movingAverage.economic)))
  if (mismatch) risks.add('PATH_MISMATCH')
  const result = point(nav)
  const comparisons = a.official.map((row) => {
    const value = atoms(row.value)
    const supported = prove(row.evidence, 'official', false)
    const scopeProven =
      row.scopeEvidence !== row.evidence && prove(row.scopeEvidence, 'officialScope', false)
    const reason = supported ? differenceReason(a, row, scopeProven) : 'OFFICIAL_PROOF_MISSING'
    const matches = reason === null
    const target = nav
    const reliable = matches && !gaps.size && !balanceError && !mismatch
    const independent = reliable ? point(target) : null
    const difference = independent !== null ? value - independent : null
    const conflict =
      reliable &&
      ((target.low !== null && value < target.low) || (target.high !== null && value > target.high))
    if (conflict) risks.add('OFFICIAL_OUTSIDE_RANGE')
    if (independent !== null && value * independent < 0n) risks.add('OPPOSITE_PNL')
    const sameWindow = row.wallet === a.wallet && row.start === a.start && row.end === a.end
    const withheld =
      supported &&
      !matches &&
      sameWindow &&
      value !== 0n &&
      result !== null &&
      value * result < 0n &&
      (row.field === 'economic_pnl' || row.field === 'leaderboard') &&
      a.period !== 'all'
    if (withheld) risks.add('UNALIGNED_OFFICIAL_SIGN')
    return { row, supported, matches, reason, independent, difference, conflict, withheld }
  })
  const conflict = comparisons.some((c) => c.conflict),
    activityConflict = checked.contradictory && activity
  if (ledger.volume > 0n && ledger.largestTrade * 10n >= ledger.volume * 9n)
    risks.add('CONCENTRATED_TRADE')
  if (ledger.nonTrade > 0n && (result === null || ledger.nonTrade * 2n > abs(result)))
    risks.add('REWARD_HEAVY')
  if (ledger.externalIn > 0n && (result === null || ledger.externalIn > abs(result)))
    risks.add('MATERIAL_POSITION_IN')
  if (ledger.externalOut > 0n && (ledger.fifo.realized.transferAdjustment ?? 0n) < 0n)
    risks.add('LOSS_TRANSFERRED_OUT')
  if (ledger.unknownFlow || gaps.has('TRANSFER_ATTRIBUTION')) risks.add('UNRESOLVED_TRANSFER')
  const inbound = new Set(ledger.transfers.filter((t) => t.quantity > 0n).map((t) => t.counterparty))
  if (inbound.size >= 3) risks.add('MANY_SOURCES')
  if (ledger.transfers.some((t) => t.quantity < 0n && t.counterparty && inbound.has(t.counterparty)))
    risks.add('RECIPROCAL_TRANSFERS')
  if (
    (opening.nav.low !== null && opening.nav.low < 0n) ||
    (closing.nav.low !== null && closing.nav.low < 0n)
  )
    risks.add('NEGATIVE_NAV')
  if (
    checked.publicBuys > 0n &&
    checked.publicBuys < SCALE &&
    result !== null &&
    abs(result) > 100n * checked.publicBuys
  )
    risks.add('TINY_DENOMINATOR')
  if (ledger.costs.unknown) risks.add('MISSING_COST')
  for (const row of a.eventMap ?? []) prove(row.evidence, 'mapping')
  const concentration = exposure(
    a,
    opening,
    closing,
    checked.events,
    !gaps.size && !balanceError && !mismatch ? result : null,
  )
  if (concentration.dominant) risks.add('CONCENTRATED_EVENT')
  const invalid = balanceError || mismatch
  const pendingScope = comparisons.some((c) => c.withheld)
  const status: Status = invalid
    ? 'INVALID'
    : conflict || activityConflict
      ? 'CONFLICT'
      : gaps.size || pendingScope
        ? 'INCOMPLETE'
        : result !== null
          ? 'VERIFIED'
          : nav.low !== null && nav.high !== null
            ? 'BOUNDED'
            : (opening.estimated || closing.estimated) &&
                opening.indications !== null &&
                closing.indications !== null
              ? 'ESTIMATED'
              : 'INCOMPLETE'
  const grade: Status = status === 'VERIFIED' && risks.has('NEGATIVE_NAV') ? 'CONFLICT' : status
  const buyComplete = checked.denominator && activity
  const rateStatus: Status =
    grade === 'VERIFIED' && (!buyComplete || checked.publicBuys <= 0n) ? 'INCOMPLETE' : grade
  const trading = point(fifo.trading)
  const reasons = [
    ...gaps,
    ...(invalid ? ['INVARIANT_FAILED'] : []),
    ...(conflict ? ['UNEXPLAINED_OFFICIAL_DIFFERENCE'] : []),
    ...(activityConflict ? ['UNEXPLAINED_ACTIVITY_DIFFERENCE'] : []),
    ...(risks.has('NEGATIVE_NAV') ? ['NEGATIVE_NAV'] : []),
  ]
  if (result === null) reasons.push('UNRESOLVED_NAV')
  if (pendingScope) reasons.push('OFFICIAL_SCOPE_REVIEW')
  const rateReasons = [
    ...reasons,
    ...(!buyComplete ? ['UNRECONCILED_PUBLIC_BUYS'] : []),
    ...(!checked.publicBuys ? ['NO_BUYS'] : []),
  ]
  const estimatedNav =
    opening.indications !== null && closing.indications !== null && point(ledger.external) !== null
      ? closing.cash +
        closing.other +
        closing.indications -
        opening.cash -
        opening.other -
        opening.indications -
        point(ledger.external)!
      : null
  const priceCoverage = {
    count: opening.priceCount + closing.priceCount,
    unverified: opening.unpriced + closing.unpriced,
    opening: opening.assets,
    closing: closing.assets,
    unresolvedOpening: opening.unresolvedValue,
    unresolvedClosing: closing.unresolvedValue,
  }
  const riskList = [...risks].sort()
  const eligible =
    grade === 'VERIFIED' &&
    !risks.has('UNRESOLVED_TRANSFER') &&
    (!activity || !risks.has('ACTIVITY_MISMATCH'))
  const range = {
    start: a.start,
    end: a.end,
    openingBlock: a.opening.block,
    closingBlock: a.closing.block,
  }
  const components = {
    realized: fifo.realized,
    unrealizedChange: fifo.change,
    fees: ledger.fees,
    costs: ledger.otherCosts,
    refund: ledger.rebates.refund,
    makerRebate: ledger.rebates.maker,
    takerRebate: ledger.rebates.taker,
    liquidity: ledger.income.liquidity,
    referral: ledger.income.referral,
    interest: ledger.income.interest,
    airdrop: ledger.income.airdrop,
    otherIncome: ledger.income.other,
    cashIn: ledger.externalCashIn,
    cashOut: ledger.externalCashOut,
    positionsIn: ledger.externalIn,
    positionsOut: ledger.externalOut,
  }
  const componentStatus = Object.fromEntries(
    Object.entries(components).map(([name, value]) => [
      name,
      {
        status: grade,
        value: invalid || gaps.size ? null : value,
      },
    ]),
  )
  return {
    version,
    wallet: a.wallet,
    period: a.period,
    range,
    verifiedAt,
    expiresAt: expiry(a.period, a.end),
    status: grade,
    reasons,
    risks: riskList,
    review: grade !== 'VERIFIED' || riskList.length > 0,
    metrics: {
      components: componentStatus,
      economic: {
        status: grade,
        value: invalid || gaps.size ? null : result,
        bounds: invalid || gaps.size ? null : nav,
        estimate: grade === 'ESTIMATED' ? estimatedNav : null,
      },
      trading: {
        status: grade,
        value: invalid || gaps.size ? null : trading,
        bounds: invalid || gaps.size ? null : fifo.trading,
      },
      roi: {
        status: rateStatus,
        reasons: rateReasons,
        numerator: rateStatus === 'VERIFIED' ? result : null,
        denominator: buyComplete ? checked.publicBuys : null,
      },
    },
    eligible: {
      amount: eligible,
      rate: eligible && rateStatus === 'VERIFIED' && !risks.has('TINY_DENOMINATOR'),
      recommend: false,
    },
    coverage: {
      concentration,
      prices: priceCoverage,
      cost: ledger.costs,
      receipts: receipts.length,
      entries: checked.events.length,
      publicRows: a.activity.length,
      publicBuys: checked.publicCount,
      collisions: checked.collisions,
      uniqueOrders: checked.comparable.size,
      publicMatch: buyComplete,
      unmatched: checked.unmatched,
      transactionDifferences: checked.differencesByTx,
      grossDifferences: checked.grossDifferences,
    },
    proofs: Object.fromEntries([...evidence].map(([key, refs]) => [key, [...refs].sort()])),
    opening: { ...opening, balances: Object.fromEntries(opening.balances) },
    closing: { ...closing, balances: Object.fromEntries(closing.balances) },
    ledger,
    comparisons,
  }
}

export type Report = ReturnType<typeof analyze>
export function verify(a: Audit, verifiedAt: number, check: EvidenceCheck = noEvidence) {
  try {
    return analyze(a, verifiedAt, check)
  } catch (error) {
    const code =
      error instanceof Error && /^[A-Z_]{2,60}$/.test(error.message) ? error.message : 'INVALID_INPUT'
    const range = {
      start: a?.start,
      end: a?.end,
      openingBlock: a?.opening?.block,
      closingBlock: a?.closing?.block,
    }
    return {
      version,
      status: 'INVALID' as const,
      reasons: [code],
      verifiedAt,
      wallet: a?.wallet,
      period: a?.period,
      range,
      metrics: null,
      coverage: null,
      review: true,
      eligible: { amount: false, rate: false, recommend: false },
    }
  }
}
export function serialize(result: ReturnType<typeof verify>) {
  return canonical(result)
}
