// Private, offline adapter for the outputs of anchors, state, discover,
// receipt, activity and book jobs. There is no input for proposed fills,
// grades, approvals or publication payloads. Only the reviewer sees Bundle.
import { address, canonical, integer, requireFact } from '@/features/reconciliation/amount'
import { continuation } from '@/features/reconciliation/checkpoint'
import {
  isCash,
  type Audit,
  type BuyObservation,
  type Mark,
  type Snapshot,
} from '@/features/reconciliation/model'
import { decodeReceipt, hexInt, proposeTrades, type RpcReceipt } from '@/features/reconciliation/polygon'
import { buildTape, tapeAfter, ticket } from '@/features/reconciliation/signals'
import { orderedReceipts } from '@/features/reconciliation/transactions'
import { seconds, type Archive } from './archive'
import { balances, header, matchesFilter, parseUint, walletFilters } from './chain'
import { comparePages, lossless, object, type Direction } from './pages'
import { bookQuote } from './quotes'
import { inputDigest, reviewer, verifyArchive, type BoundaryProof, type Bundle } from './review'
import { assess, restore, stageTape } from './staging'

type Boundary = BoundaryProof & {
  block: string
  inventoryEvidence: string
  // This adapter supports an explicitly reviewed on-chain-only scope.
  // Do not fill missing external balances or liabilities with zero.
  otherAssets: '0'
  liabilities: '0'
}
export type OrderMaterials = Required<
  Pick<Bundle, 'registry' | 'networks' | 'decimals' | 'pages' | 'logPages' | 'prehistory'>
> & {
  wallet: string
  end: number
  opening: Boundary
  closing: Boundary
  receipts: { proof: string; index: string }[]
  valuations: { token: string; proof: string; method: 'bid' | 'mid' }[]
}

// Only a decoder. verifyArchive must separately bind every request, provider,
// timestamp, network, block and state to the reconstructed audit.
function result(db: Archive, ref: string) {
  const body = object(lossless(db.body(ref)))
  requireFact(
    body.jsonrpc === '2.0' && body.id === '1' && !body.error && body.result != null,
    'RPC_RESULT',
  )
  return body.result
}
function snapshot(db: Archive, m: OrderMaterials, side: Boundary): Snapshot {
  const { block, inventoryEvidence, otherAssets, liabilities } = side
  requireFact(otherAssets === '0' && liabilities === '0', 'EXTERNAL_BALANCES_REQUIRE_REVIEW')
  const { number, at, hash } = header(result(db, block))
  const nextAt = header(result(db, side.next)).at
  const assets = Object.keys(side.balances).map((k) => k.slice(k.lastIndexOf('/') + 1))
  const tokens = [...new Set(assets.filter((asset) => !isCash(asset)))].sort()
  const positions = new Map<string, string>()
  for (const { asset, key } of balances(m.wallet, m.registry, number, tokens)) {
    requireFact(side.balances[key], 'MISSING_STATE')
    const quantity = parseUint(result(db, side.balances[key]))
    if (quantity === '0') continue
    requireFact(!positions.has(asset), 'AMBIGUOUS_POSITION_CONTRACT')
    positions.set(asset, quantity)
  }
  return {
    block: { number, at, hash, nextAt, evidence: block },
    inventoryEvidence,
    otherAssets,
    liabilities,
    balances: [...positions].map(([asset, quantity]) => ({ asset, quantity })),
  }
}
function openingState(db: Archive, m: OrderMaterials) {
  const state = snapshot(db, m, m.opening)
  if ('checkpoint' in m.prehistory) {
    const prior = restore(db, m.prehistory.checkpoint)
    requireFact(
      'ledger' in prior.report && prior.wallet === m.wallet && prior.audit.end === m.end - 86400,
      'OPENING_CHECKPOINT',
    )
    const previous = continuation(prior.audit, prior.report)
    // verifyArchive also checks the exact persisted snapshot and every
    // eth_call. Keep FIFO lots and moving basis, including dormant tokens.
    requireFact(
      canonical({ ...previous.block, evidence: state.block.evidence }) === canonical(state.block) &&
        previous.inventoryEvidence === state.inventoryEvidence &&
        previous.otherAssets === state.otherAssets &&
        previous.liabilities === state.liabilities,
      'OPENING_CHECKPOINT',
    )
    return previous
  }
  requireFact(
    state.balances.every((b) => isCash(b.asset)),
    'OPENING_COST_REQUIRED',
  )
  return state
}
function activity(db: Archive, m: OrderMaterials) {
  const pages = (dir: Direction) => {
    let cursor: string | null = null
    return m.pages[dir].map((ref) => {
      const raw = db.body(ref)
      const page = { raw, ref, cursor: cursor as string | null }
      cursor = object(object(lossless(raw)).pagination).next_cursor as string | null
      return page
    })
  }
  return comparePages(
    pages('DESC'),
    pages('ASC'),
    { wallet: m.wallet, start: m.end - 86400, end: m.end },
    m.pages.limit,
  ).rows
}
function fills(db: Archive, m: OrderMaterials, rows: BuyObservation[]) {
  const pending = new Map<string, { row: BuyObservation; count: number }>()
  const key = (tx: string, at: number, side: string, token: string, size: string, gross: string) =>
    [tx, at, side, token, size, gross].join('/')
  for (const row of rows) {
    requireFact(row.amount && row.amount !== '0', 'MISSING_REPORTED_AMOUNT')
    const k = key(row.tx, row.at, row.side, row.token, row.quantity, row.amount)
    const prior = pending.get(k)
    // Equal repeated observations require equally many distinct order logs.
    // A different memo price/condition cannot be assigned by array order.
    requireFact(
      !prior || (prior.row.price === row.price && prior.row.condition === row.condition),
      'AMBIGUOUS_FILL',
    )
    pending.set(k, { row, count: (prior?.count ?? 0) + 1 })
  }
  const independent: Bundle['independent'] = {}
  const unknownLogs: string[] = []
  const filters = walletFilters(m.wallet)
  const receipts = m.receipts.map(({ proof, index }) => {
    const raw = object(result(db, proof)) as RpcReceipt
    const number = hexInt(raw.blockNumber)
    const b = db.block(number)
    requireFact(b && typeof b.hash === 'string' && typeof b.at === 'number', 'RECEIPT_FORK')
    const { receipt, unsupported } = decodeReceipt(
      raw,
      { number, hash: b.hash, at: b.at },
      m.registry,
      proof,
    )
    requireFact(!independent[receipt.tx], 'DUPLICATE_RECEIPT')
    independent[receipt.tx] = index
    if (unsupported.length) {
      const unknown = new Set(unsupported)
      requireFact(
        !raw.logs.some(
          (l) => unknown.has(hexInt(l.logIndex)) && filters.some((f) => matchesFilter(l, f)),
        ),
        'UNKNOWN_WALLET_LOG',
      )
      unknownLogs.push(proof)
    }
    const orders = new Map(receipt.orders.map((o) => [o.logIndex, o]))
    receipt.entries = proposeTrades(receipt, m.wallet)
    requireFact(receipt.entries.length, 'NON_TRADE_REQUIRES_ATTRIBUTION')
    for (const entry of receipt.entries) {
      const o = orders.get(entry.orderLog!)!
      const k = key(receipt.tx, b.at, o.side, o.token, o.quantity, o.gross)
      const match = pending.get(k)
      requireFact(match, 'UNMATCHED_ORDER')
      entry.condition = match.row.condition
      entry.price = match.row.price
      match.count--
      if (!match.count) pending.delete(k)
    }
    return receipt
  })
  requireFact(!pending.size, 'UNMATCHED_ACTIVITY')
  return { receipts, independent, unknownLogs }
}
function marks(db: Archive, m: OrderMaterials, now: number) {
  const byToken = new Map<string, Mark>()
  for (const { token, proof, method } of [...m.valuations].sort((a, b) =>
    a.proof.localeCompare(b.proof),
  )) {
    const q = bookQuote(db, proof, token, method)
    requireFact(q.at <= m.end && db.get(proof).captured <= now, 'FUTURE_QUOTE')
    const mark = byToken.get(token) ?? { token, quotes: [] }
    mark.quotes!.push(q)
    byToken.set(token, mark)
  }
  return [...byToken.values()]
}

// Structural gaps that are otherwise easy to confuse with missing approval
// in a pre-review report. Full verification still checks interval coverage.
function missing(m: OrderMaterials) {
  const gaps: string[] = []
  if (!m.pages?.ASC?.length || !m.pages?.DESC?.length) gaps.push('ACTIVITY_PAGES')
  if (!m.registry?.length || !Object.keys(m.networks ?? {}).length) gaps.push('CONTRACTS')
  if (
    !m.registry?.some((c) => isCash(c.kind)) ||
    m.registry.some((c) => isCash(c.kind) && !m.decimals?.[c.evidence])
  )
    gaps.push('DECIMALS')
  if (!m.logPages?.length) gaps.push('LOG_PAGES')
  if (
    !m.prehistory ||
    !('checkpoint' in m.prehistory ? m.prehistory.checkpoint : m.prehistory.logPages?.length)
  )
    gaps.push('PREHISTORY')
  if (!m.receipts?.length || m.receipts.some((r) => !r.proof)) gaps.push('RECEIPTS')
  if (m.receipts?.some((r) => !r.index)) gaps.push('INDEPENDENT_INDEX')
  for (const side of ['opening', 'closing'] as const) {
    const b = m[side]
    if (
      !b?.block ||
      !b.next ||
      !b.finality ||
      !b.inventoryEvidence ||
      !Object.keys(b.balances ?? {}).length
    )
      gaps.push(side.toUpperCase() + '_STATE')
  }
  return gaps
}
function pendingReview(db: Archive, bundle: Bundle, unknownLogs: string[], now: number) {
  const approved = reviewer(db, bundle, now)
  const counts: Record<string, number> = {}
  const seen = new Set<string>()
  const need = (purpose: string, proof: string) => {
    const key = purpose + '/' + proof
    if (!seen.has(key) && !approved(proof, purpose)) counts[purpose] = (counts[purpose] ?? 0) + 1
    seen.add(key)
  }
  const a = bundle.audit
  for (const [purpose, proof] of Object.entries(a.evidence)) need(purpose, proof)
  for (const c of bundle.registry) need('deployment', c.evidence)
  for (const s of [a.opening, a.closing]) {
    need('snapshot', s.block.evidence)
    need('inventory', s.inventoryEvidence!)
  }
  for (const b of a.opening.balances) for (const lot of b.lots ?? []) need('cost', lot.evidence)
  for (const r of a.receipts) {
    need('receipt', r.evidence)
    need('entry', r.evidence)
  }
  for (const mark of a.marks) for (const q of mark.quotes ?? []) need('valuation', q.evidence)
  for (const ref of unknownLogs) need('unknownLog', ref)
  return counts
}

// verifyArchive already validated these requests. Identify missing or
// overlapping shards separately from an outstanding history review.
function incompleteFilters(db: Archive, wallet: string, refs: string[], from: number, to: number) {
  const ranges = new Map(walletFilters(wallet).map((f) => [canonical(f), [] as [number, number][]]))
  const read = db.sql.prepare('SELECT request FROM artifacts WHERE id=?')
  for (const ref of refs) {
    const q = JSON.parse(String(read.get(ref)?.request)).params[0]
    ranges.get(canonical(q.topics))!.push([hexInt(q.fromBlock), hexInt(q.toBlock)])
  }
  return [...ranges.values()].filter((spans) => {
    let next = from
    for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
      if (start !== next) return true
      next = end + 1
    }
    return next !== to + 1
  }).length
}

// Same frozen input, same local generation. A new checked second must not
// silently revive an appraisal that an operator or a fork already revoked.
function priorStage(db: Archive, a: Audit, digest: string) {
  const revoked = db.sql
    .prepare(
      "SELECT 1 FROM assessments a JOIN inputs i ON i.assessment=a.id WHERE a.wallet=? AND a.period='day' AND a.cutoff=? AND i.digest=? AND a.revoked IS NOT NULL LIMIT 1",
    )
    .get(a.wallet, a.end, digest)
  requireFact(!revoked, 'REVOKED_INPUT')
  const head = db.sql
    .prepare(
      'SELECT generation,cutoff,revoked FROM staged WHERE stream=? ORDER BY generation DESC LIMIT 1',
    )
    .get(ticket(a.wallet))
  if (!head || Number(head.cutoff) < a.end) return null
  requireFact(head.cutoff === a.end, 'STALE_CUTOFF')
  const match = db.sql
    .prepare(
      'SELECT c.assessment FROM constituents c JOIN inputs i ON i.assessment=c.assessment WHERE c.stream=? AND c.generation=? AND i.digest=?',
    )
    .get(ticket(a.wallet), head.generation, digest)
  requireFact(head.revoked === null && typeof match?.assessment === 'string', 'CUTOFF_CONFLICT')
  return { generation: integer(Number(head.generation)), id: match.assessment }
}

function timing(end: number, now: number) {
  // orders-v1 expires exclusively, irrespective of the ledger report's TTL.
  const expires = integer(end + 120)
  return { cutoff: end, asOf: now, expires, remainingSeconds: Math.max(0, expires - now) }
}
export function prepareOrderBundle(
  db: Archive,
  materials: OrderMaterials,
  checked: number,
  now = seconds(),
) {
  const m = structuredClone(materials)
  const { wallet, end, pages, registry, networks, decimals } = m
  address(wallet)
  integer(now, integer(end, 86400))
  integer(checked)
  requireFact(!missing(m).length, 'MISSING_MATERIALS')
  registry.sort((a, b) => a.address.localeCompare(b.address) || a.start - b.start)
  if ('logPages' in m.prehistory) m.prehistory.logPages.sort()
  const rows = activity(db, m)
  const { receipts, independent, unknownLogs } = fills(db, m, rows)
  const opening = openingState(db, m)
  const closing = snapshot(db, m, m.closing)
  const cash = registry.find((c) => isCash(c.kind))!
  const audit: Audit = {
    wallet,
    start: end - 86400,
    end,
    period: 'day',
    chainId: 137,
    opening,
    closing,
    activity: rows,
    receipts,
    marks: marks(db, m, now),
    groups: [],
    official: [],
    evidence: {},
  }
  audit.receipts = orderedReceipts(audit)
  const first = audit.receipts[0]
  // These are pointers into the complete digest-bound file, not findings.
  audit.evidence = {
    history: opening.block.evidence,
    finality: m.closing.finality,
    contracts: cash.evidence,
    cashParity: cash.evidence,
    activity: pages.DESC[0],
    pagination: pages.ASC[0],
    transfers: first.evidence,
    fees: first.evidence,
    independent: independent[first.tx],
  }
  const boundary = ({ next, finality, balances }: Boundary): BoundaryProof => ({
    next,
    finality,
    balances,
  })
  const bundle: Bundle = {
    audit,
    registry,
    pages,
    independent,
    networks,
    decimals,
    anchors: { opening: boundary(m.opening), closing: boundary(m.closing) },
    prehistory: m.prehistory,
    logPages: m.logPages.sort(),
  }
  const { id, result: report } = verifyArchive(db, bundle, now, false)
  const digest = inputDigest(bundle)
  const prior = priorStage(db, audit, digest)
  requireFact(!prior || prior.generation <= now, 'CLOCK_REGRESSION')
  const pending = pendingReview(db, bundle, unknownLogs, now)
  const clock = timing(end, now)
  const reasons = new Set(report.reasons)
  const incomplete = {
    window: incompleteFilters(db, wallet, m.logPages, opening.block.number + 1, closing.block.number),
    inventory:
      'logPages' in m.prehistory
        ? incompleteFilters(db, wallet, m.prehistory.logPages, 0, opening.block.number)
        : 0,
  }
  if (incomplete.window) reasons.add('LOG_COVERAGE')
  if (incomplete.inventory) reasons.add('PREHISTORY_COVERAGE')
  if (Object.keys(pending).length) reasons.add('REVIEW_REQUIRED')
  let start: number | null = null
  let newOrders: number | null = null
  if (!clock.remainingSeconds) reasons.add('EXPIRED')
  if (
    'ledger' in report &&
    report.status === 'VERIFIED' &&
    !Object.keys(pending).length &&
    clock.remainingSeconds
  ) {
    if (!report.eligible.amount || !report.coverage.publicMatch) reasons.add('ORDER_EVIDENCE_REQUIRED')
    else {
      const frame = buildTape(audit, report, id, now)
      start = frame.start
      if (checked < start || checked > end) reasons.add('CHECKPOINT_NOT_COVERED')
      else newOrders = tapeAfter(frame, wallet, checked, checked, now).length
    }
  }
  const summary = {
    ...clock,
    checked,
    start,
    newOrders,
    pending,
    incomplete,
    ledger: report.status,
    amountEligible: report.eligible.amount,
    rateEligible: report.eligible.rate,
    publicMatch: report.coverage?.publicMatch ?? null,
    receipts: receipts.length,
    observations: rows.length,
    reasons: [...reasons].sort(),
    stageable: newOrders !== null && !reasons.size,
  }
  return { bundle, digest, summary }
}

// Diagnostics for the scheduler contain neither private bundle contents nor
// raw exceptions. Missing evidence never reads as zero new orders.
export function inspectOrderMaterials(db: Archive, m: OrderMaterials, checked: number, now = seconds()) {
  try {
    integer(now, integer(m.end, 86400))
    const reasons = missing(m)
    if (reasons.length) return { ...timing(m.end, now), stageable: false, newOrders: null, reasons }
    return prepareOrderBundle(db, m, checked, now).summary
  } catch (error) {
    const code =
      error instanceof Error && /^[A-Z0-9_]{2,64}$/.test(error.message)
        ? error.message
        : 'INVALID_MATERIALS'
    return {
      ...(Number.isSafeInteger(m?.end) &&
        m.end > 0 &&
        m.end < Number.MAX_SAFE_INTEGER - 120 &&
        Number.isSafeInteger(now) &&
        timing(m.end, now)),
      stageable: false,
      newOrders: null,
      reasons: [code],
    }
  }
}

// Rebuild from pinned originals after independent review. assess and
// stageTape perform their own full replays. Dispatch is separately authorized.
export async function stageReviewedOrders(
  db: Archive,
  m: OrderMaterials,
  digest: string,
  checked: number,
  clock = seconds,
) {
  const at = clock()
  const prepared = prepareOrderBundle(db, m, checked, at)
  requireFact(prepared.digest === digest, 'REVIEW_INPUT_CHANGED')
  requireFact(prepared.summary.stageable, 'ORDERS_NOT_READY')
  const prior = priorStage(db, prepared.bundle.audit, digest)
  const id = prior?.id ?? assess(db, prepared.bundle, at).id
  const generation = integer(clock(), at)
  requireFact(generation < prepared.summary.expires, 'EXPIRED')
  const staged = await stageTape(db, id, prior?.generation ?? generation)
  requireFact(integer(clock(), generation) < staged.expires, 'EXPIRED')
  return staged
}
