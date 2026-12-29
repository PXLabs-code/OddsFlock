import {
  add,
  address,
  atoms,
  canonical,
  differences,
  hash,
  integer,
  requireFact,
} from '@/features/reconciliation/amount'
import { type Audit, type Snapshot, isCash, version } from '@/features/reconciliation/model'
import {
  candidates,
  decodeEvents,
  decodeReceipt,
  hexInt,
  managerPayout,
  positionParts,
  word,
  type Contract,
  type Log,
  type RpcReceipt,
} from '@/features/reconciliation/polygon'
import { orderedReceipts } from '@/features/reconciliation/transactions'
import { verify, type EvidenceCheck } from '@/features/reconciliation/verify'
import { continuation } from '@/features/reconciliation/checkpoint'
import { Archive, seconds, assessmentId, type Evidence } from './archive'
import {
  balances,
  bindIssuer,
  discoverAssets,
  header,
  indexDifference,
  parseUint,
  matchesFilter,
  walletFilters,
} from './chain'
import { leaderboard, pnlEndpoints, walletStanding, tokenMapping } from './references'
import { activityParams } from './markets'
import { checkQuotes } from './quotes'
import { comparePages, digest, lossless, object, type Direction } from './pages'

// Only local reviewers with access to the evidence store can bind findings
// to the exact frozen input. No grade, balances or approvals in public JSON.
export type BoundaryProof = { next: string; finality: string; balances: Record<string, string> }
export type PayoutProof =
  | {
      kind: 'ctf'
      condition: string
      outcome: number
      contract: string
      denominator: string
      mapping: string
    }
  | { kind: 'module'; contract: string }
export type Bundle = {
  audit: Audit
  registry: Contract[]
  anchors: { opening: BoundaryProof; closing: BoundaryProof }
  pages?: { ASC: string[]; DESC: string[]; limit: number }
  independent: Record<string, string>
  networks?: Record<string, string>
  decimals?: Record<string, string>
  logPages?: string[]
  prehistory?: { logPages: string[] } | { checkpoint: string }
  payouts?: Record<string, PayoutProof>
  books?: Record<string, string>
}
const policies: Record<string, string> = {
  history: 'B',
  pagination: 'A',
  contracts: 'B',
  finality: 'B',
  independent: 'D',
  fees: 'B',
  transfers: 'B',
  cashParity: 'ABC',
  activity: 'A',
  snapshot: 'B',
  inventory: 'BC',
  cost: 'BC',
  receipt: 'B',
  entry: 'B',
  transferPrice: 'ABC',
  ownership: 'BD',
  payout: 'BC',
  valuation: 'ABC',
  exclusive: 'B',
  payoutGrid: 'B',
  official: 'A',
  officialScope: 'A',
  mapping: 'A',
  deployment: 'B',
  unknownLog: 'B',
  aggregate: 'B',
  book: 'A',
}
export function inputDigest(bundle: Bundle) {
  return digest(canonical({ version, bundle }))
}
export function recordReview(
  db: Archive,
  bundle: Bundle,
  findings: { proof: string; purpose: string }[],
  rationale: string,
  now = seconds(),
) {
  requireFact(
    rationale.trim().length >= 20 && rationale.length <= 4096 && findings.length > 0,
    'REVIEW_REQUIRED',
  )
  const input = inputDigest(bundle)
  const content = { version, input, findings, rationale, at: now }
  return db.atomic(() => {
    const review = db.put({
      source: 'review',
      request: 'evidence-review/' + input,
      upstream: 'offline',
      captured: now,
      status: 200,
      bytes: Buffer.from(canonical(content)),
    })
    const statement = db.sql.prepare('INSERT OR IGNORE INTO approvals VALUES(?,?,?,?,?)')
    for (const { proof, purpose } of findings) {
      const row = db.get(proof)
      requireFact(
        Object.hasOwn(policies, purpose) &&
          policies[purpose].includes(row.source) &&
          row.captured <= now &&
          row.status === 200 &&
          row.bytes.length,
        'UNSUPPORTED_PROOF',
      )
      statement.run(input, purpose, proof, review, now)
    }
    return review
  })
}
export function reviewer(db: Archive, bundle: Bundle, now = seconds()): EvidenceCheck {
  const input = inputDigest(bundle)
  const rows = db.sql
    .prepare(
      'SELECT purpose,proof,review,reviewed_at FROM approvals WHERE input_digest=? AND reviewed_at<=?',
    )
    .all(input, now) as { purpose: string; proof: string; review: string; reviewed_at: number }[]
  const reviews = new Map<string, Set<string>>(),
    approved = new Set<string>()
  for (const row of rows) {
    if (!reviews.has(row.review)) {
      const review = db.get(row.review)
      requireFact(
        review.source === 'review' &&
          review.request === 'evidence-review/' + input &&
          review.captured === row.reviewed_at,
        'REVIEW_SOURCE',
      )
      const memo = JSON.parse(db.body(row.review))
      requireFact(
        memo.version === version &&
          memo.input === input &&
          memo.at === row.reviewed_at &&
          Array.isArray(memo.findings),
        'REVIEW_BINDING',
      )
      reviews.set(
        row.review,
        new Set(
          memo.findings.map(
            (item: { purpose: string; proof: string }) => item.purpose + '/' + item.proof,
          ),
        ),
      )
    }
    const key = row.purpose + '/' + row.proof
    const artifact = db.get(row.proof)
    requireFact(
      artifact.status === 200 &&
        artifact.bytes.length &&
        artifact.captured <= row.reviewed_at &&
        Object.hasOwn(policies, row.purpose) &&
        policies[row.purpose].includes(artifact.source) &&
        reviews.get(row.review)!.has(key),
      'PROOF_BINDING',
    )
    approved.add(key)
  }
  return (proof, purpose) => approved.has(purpose + '/' + proof)
}

function rpc(db: Archive, proof: string, origin: Evidence['source'], method: string, params: unknown[]) {
  const row = db.get(proof)
  requireFact(
    row.source === origin &&
      row.status === 200 &&
      row.request === canonical({ id: 1, jsonrpc: '2.0', method, params }),
    'RPC_ORIGIN',
  )
  const data = object(lossless(db.body(proof)))
  requireFact(
    data.jsonrpc === '2.0' && data.id === '1' && !data.error && data.result != null,
    'RPC_RESULT',
  )
  return data.result
}
const hex = (n: number) => '0x' + integer(n).toString(16)
function checkState(
  db: Archive,
  bundle: Bundle,
  snapshot: Snapshot,
  b: BoundaryProof,
  tokens: string[],
  issuers: Map<string, string>,
) {
  const { block } = snapshot
  const read = (ref: string, tag: string) => {
    const h = header(rpc(db, ref, 'B', 'eth_getBlockByNumber', [tag, false]))
    requireFact(db.get(ref).captured >= h.at, 'PREMATURE_HEADER')
    return h
  }
  const current = read(block.evidence, hex(block.number)),
    next = read(b.next, hex(block.number + 1)),
    finality = read(b.finality, 'finalized')
  requireFact(
    current.number === block.number &&
      current.at === block.at &&
      current.hash === block.hash &&
      db.block(block.number)?.hash === block.hash &&
      next.number === block.number + 1 &&
      next.parent === current.hash &&
      next.at === block.nextAt &&
      next.number <= finality.number &&
      db.block(next.number)?.hash === next.hash &&
      db.block(finality.number)?.hash === finality.hash,
    'SNAPSHOT_FORK',
  )
  const reported = new Map(snapshot.balances.map((b) => [b.asset, b.quantity]))
  const queries = balances(bundle.audit.wallet, bundle.registry, block.number, tokens)
  if (block.number === 0)
    requireFact(
      snapshot.balances.length === 0 &&
        snapshot.otherAssets === '0' &&
        snapshot.liabilities === '0' &&
        bundle.audit.period === 'all',
      'NONEMPTY_GENESIS',
    )
  const actual = new Map<string, string>()
  requireFact(Object.keys(b.balances).length === queries.length, 'SNAPSHOT_QUERY_SET')
  for (const q of queries) {
    requireFact(db.get(b.balances[q.key]).captured >= block.at, 'PREMATURE_BALANCE')
    const value = parseUint(
      rpc(db, b.balances[q.key], 'C', 'eth_call', [{ to: q.to, data: q.data }, hex(block.number)]),
    )
    if (value !== '0') bindIssuer(issuers, q.asset, q.to)
    if (value !== '0' || !actual.has(q.asset)) actual.set(q.asset, value)
  }
  for (const [asset, quantity] of actual) {
    requireFact(quantity === (reported.get(asset) ?? '0'), 'SNAPSHOT_DIFFERENCE')
    reported.delete(asset)
  }
  requireFact(!reported.size, 'UNCHECKED_BALANCE')
}
function originalPages(db: Archive, b: Bundle, dir: Direction) {
  const list = b.pages!
  let cursor: string | null = null
  return list[dir].map((ref) => {
    const artifact = db.get(ref)
    const url = new URL(artifact.request, 'https://data-api.polymarket.com')
    const params = activityParams(b.audit, dir, list.limit, cursor)
    requireFact(
      artifact.captured >= b.audit.end &&
        artifact.source === 'A' &&
        artifact.status === 200 &&
        artifact.upstream === 'data-api.polymarket.com' &&
        url.origin === 'https://data-api.polymarket.com' &&
        artifact.request === url.pathname + url.search &&
        url.pathname === '/v2/activity' &&
        url.searchParams.size === Object.keys(params).length &&
        Object.entries(params).every(([key, value]) => url.searchParams.get(key) === value),
      'PAGE_REQUEST',
    )
    const raw = db.body(ref)
    const page = { ref, raw, cursor: cursor as string | null }
    cursor = object(object(lossless(raw)).pagination).next_cursor as string | null
    return page
  })
}

// Compare all mechanically checkable evidence again, even when reviewed.
// Ownership, complete prehistory and economic interpretation also require
// documentary review. Source operators may share an upstream node.
export function verifyArchive(db: Archive, bundle: Bundle, now = seconds(), persist = true) {
  const a = bundle.audit
  const check = reviewer(db, bundle, now)
  const receipts = orderedReceipts(a)
  const gaps = new Set<string>()
  for (const contract of bundle.registry) {
    if (!check(contract.evidence, 'deployment')) gaps.add('contracts')
    requireFact(
      contract.decimals === 6 && integer(contract.through) >= integer(contract.start),
      'CONTRACT_WINDOW',
    )
  }
  if (!bundle.registry.length) gaps.add('contracts')
  validateProviders(db, bundle, now, gaps)
  checkQuotes(db, a, check, gaps)
  for (const item of a.eventMap ?? []) {
    if (!check(item.evidence, 'mapping')) continue
    const proof = db.get(item.evidence)
    requireFact(
      proof.upstream === 'data-api.polymarket.com' &&
        proof.request === '/v2/tokens?token_id=' + item.token &&
        tokenMapping(db.body(item.evidence), item.token, item.condition).event === item.event,
      'EVENT_MAPPING',
    )
  }
  const logs = chainCoverage(db, bundle)
  if (!logs.complete) gaps.add('history')
  const issuers = new Map<string, string>()
  if (!inventoryCoverage(db, bundle, issuers, now)) gaps.add('inventory')
  for (const row of a.official) if (check(row.evidence, 'official')) checkOfficial(db, row, a.period)
  for (const r of receipts)
    for (const m of r.transfers) {
      if (m.from === a.wallet || m.to === a.wallet) bindIssuer(issuers, m.asset, m.contract)
    }
  const tokens = discoverAssets([...a.opening.balances, ...a.closing.balances], receipts, a.wallet)
  for (const side of ['opening', 'closing'] as const)
    checkState(db, bundle, a[side], bundle.anchors[side], tokens, issuers)
  for (const mark of a.marks)
    for (const p of mark.resolutions ?? []) {
      if (p.block.number > a.closing.block.number) continue
      const block = db.block(p.block.number)
      requireFact(block?.hash === p.block.hash && block.at === p.block.at, 'PAYOUT_FORK')
      requireFact(db.get(p.evidence).captured >= p.block.at, 'PREMATURE_PAYOUT')
      const spec = bundle.payouts?.[p.evidence + '/' + mark.token]
      if (!spec) {
        gaps.add('payout')
        continue
      }
      const to = address(spec.contract)
      const height = hex(p.block.number)
      const active = bundle.registry.filter(
        (c) => c.start <= p.block.number && p.block.number <= c.through,
      )
      const issuer = issuers.get(mark.token)
      const result = (proof: string, data: string) =>
        rpc(db, proof, 'C', 'eth_call', [{ to, data }, height])
      if (spec.kind === 'ctf') {
        requireFact(
          active.some((c) => c.kind === 'ctf' && c.address === to) && issuer === to,
          'PAYOUT_ISSUER',
        )
        const key = hash(spec.condition).slice(2)
        if (!spec.mapping || !check(spec.mapping, 'mapping')) gaps.add('payout')
        else {
          const raw = db.get(spec.mapping)
          requireFact(
            raw.upstream === 'data-api.polymarket.com' &&
              raw.request === '/v2/tokens?token_id=' + mark.token,
            'TOKEN_SOURCE',
          )
          const ref = tokenMapping(db.body(spec.mapping), mark.token, spec.condition)
          requireFact(
            ref.module === 'v1_ctf' &&
              ref.outcome === spec.outcome &&
              a.activity.every((r) => r.token !== mark.token || r.condition === spec.condition),
            'PAYOUT_MAPPING',
          )
        }
        requireFact(db.get(spec.denominator).captured >= p.block.at, 'PREMATURE_PAYOUT')
        const n = parseUint(result(p.evidence, '0x0504c814' + key + word(BigInt(integer(spec.outcome)))))
        const d = parseUint(result(spec.denominator, '0xdd34de67' + key))
        requireFact(n === p.numerator && d === p.denominator && d !== '0', 'PAYOUT_STATE')
      } else {
        const parts = positionParts(mark.token)
        const moduleKind =
          parts.module === 1 ? 'binaryModule' : parts.module === 2 ? 'negRiskModule' : null
        requireFact(
          spec.kind === 'module' &&
            moduleKind &&
            parts.outcome <= 1 &&
            active.some((c) => c.kind === moduleKind && c.address === to) &&
            active.some((c) => c.kind === 'manager' && c.address === issuer),
          'PAYOUT_ISSUER',
        )
        const vector = managerPayout(String(result(p.evidence, '0xe4939c77' + parts.condition.slice(2))))
        requireFact(
          vector.length === 2 &&
            p.numerator === String(vector[parts.outcome]) &&
            p.denominator === '1000000',
          'PAYOUT_STATE',
        )
      }
    }
  if (bundle.pages) {
    const parsed = comparePages(
      originalPages(db, bundle, 'DESC'),
      originalPages(db, bundle, 'ASC'),
      a,
      bundle.pages.limit,
    )
    requireFact(canonical(parsed.rows) === canonical(a.activity), 'PUBLIC_RECORD_CONFLICT')
    if (
      !parsed.refs.includes(a.evidence.activity ?? '') ||
      !parsed.refs.includes(a.evidence.pagination ?? '')
    )
      gaps.add('pagination')
  } else {
    gaps.add('activity')
    gaps.add('pagination')
  }
  for (const r of receipts) {
    requireFact(
      db.block(r.block.number)?.hash === r.block.hash && db.block(r.block.number)?.at === r.block.at,
      'RECEIPT_FORK',
    )
    requireFact(db.get(r.evidence).captured >= r.block.at, 'PREMATURE_RECEIPT')
    const raw = rpc(db, r.evidence, 'B', 'eth_getTransactionReceipt', [r.tx]) as RpcReceipt
    logs.receipt(raw)
    const { receipt, unsupported } = decodeReceipt(raw, r.block, bundle.registry, r.evidence, r.entries)
    requireFact(canonical(receipt) === canonical(r), 'RECEIPT_CHANGED')
    if (unsupported.length) {
      const unexplained = new Set(unsupported)
      if (
        !check(r.evidence, 'unknownLog') ||
        raw.logs.some((log) => unexplained.has(hexInt(log.logIndex)) && logs.concernsWallet(log))
      )
        gaps.add('contracts')
    }
    if (r.entries.some((e) => e.evidence !== r.evidence)) gaps.add('entry')
    if (r.entries.some((e) => e.aggregate && !check(e.evidence, 'aggregate'))) gaps.add('entry')
    const ref = bundle.independent[r.tx]
    if (!ref) {
      gaps.add('independent')
      continue
    }
    const index = db.get(ref)
    requireFact(
      index.captured >= r.block.at &&
        index.source === 'D' &&
        index.status === 200 &&
        index.request === '/api/v2/transactions/' + r.tx + '/token-transfers' &&
        !indexDifference(a.wallet, r, db.body(ref)).length,
      'INDEX_DIFFERENCE',
    )
  }
  logs.finish()
  const result = verify(a, now, (ref, purpose) => !gaps.has(purpose) && check(ref, purpose))
  const binding = inputDigest(bundle)
  const id = persist
    ? db.save(a, result, { digest: binding, bundle: canonical(bundle) })
    : assessmentId(canonical(a), canonical(result), binding)
  return { id, result }
}

function validateProviders(db: Archive, b: Bundle, now: number, gaps: Set<string>) {
  const refs = new Set<string>([
    ...b.registry.map((c) => c.evidence),
    ...Object.values(b.decimals ?? {}),
    ...(b.logPages ?? []),
    ...b.audit.receipts.map((r) => r.evidence),
    ...Object.values(b.independent),
    ...(b.pages?.ASC ?? []),
    ...(b.pages?.DESC ?? []),
  ])
  for (const k of ['opening', 'closing'] as const) {
    const boundary = b.anchors[k]
    for (const id of [
      boundary.next,
      boundary.finality,
      b.audit[k].block.evidence,
      ...Object.values(boundary.balances),
    ])
      refs.add(id)
  }
  for (const mark of b.audit.marks)
    for (const p of mark.resolutions ?? []) {
      if (p.block.number > b.audit.closing.block.number) continue
      const binding = b.payouts?.[p.evidence + '/' + mark.token]
      if (!binding) continue
      refs.add(p.evidence)
      if (binding.kind === 'ctf') refs.add(binding.denominator)
    }
  if (b.prehistory && 'logPages' in b.prehistory) for (const ref of b.prehistory.logPages) refs.add(ref)
  const chains = new Set<string>()
  for (const [host, id] of Object.entries(b.networks ?? {})) {
    requireFact(
      db.get(id).upstream === host &&
        db.get(id).captured <= now &&
        rpc(db, id, 'B', 'eth_chainId', []) === '0x89',
      'CHAIN_ID',
    )
    chains.add(host)
  }
  const source = db.sql.prepare('SELECT source,upstream,captured FROM artifacts WHERE id=?')
  for (const id of refs) {
    const row = source.get(id)
    requireFact(row && Number(row.captured) <= now, 'EVIDENCE_TIME')
    if ((row.source === 'B' || row.source === 'C') && !chains.has(String(row.upstream)))
      gaps.add('contracts')
  }
  for (const [i, c] of b.registry.entries()) {
    requireFact(
      Object.hasOwn(candidates, c.kind) &&
        !b.registry.some(
          (o, j) => i !== j && c.address === o.address && o.start <= c.through && o.through >= c.start,
        ),
      'CONTRACT_OVERLAP',
    )
    requireFact(candidates[c.kind] === c.address, 'UNREGISTERED_ADDRESS')
    const request = object(JSON.parse(db.get(c.evidence).request))
    const params = request.params
    requireFact(
      Array.isArray(params) && params.length === 2 && typeof params[1] === 'string',
      'DEPLOYMENT_QUERY',
    )
    const height = hexInt(params[1])
    requireFact(c.start <= height && height <= c.through && db.block(height), 'CONTRACT_WINDOW')
    const code = rpc(db, c.evidence, 'B', 'eth_getCode', [address(c.address), hex(height)])
    requireFact(typeof code === 'string' && /^0x([a-f0-9]{2})+$/.test(code), 'NO_CODE')
    if (isCash(c.kind)) {
      const ref = b.decimals?.[c.evidence]
      if (!ref) gaps.add('contracts')
      else
        requireFact(
          parseUint(
            rpc(db, ref, 'C', 'eth_call', [{ to: c.address, data: '0x313ce567' }, hex(height)]),
          ) === '6',
          'DECIMALS',
        )
    }
  }
}

// Cross-check every requested interval in *both* directions. Two snapshots
// alone miss a round trip that leaves no inventory difference. This checks
// for holes and missing receipts; independent review still has to rule out
// a provider that silently omitted an entire transaction from both feeds.
function chainCoverage(db: Archive, b: Bundle, prior?: { refs: string[]; accept: (l: Log) => void }) {
  const filters = walletFilters(b.audit.wallet)
  const ranges = filters.map(() => [] as [number, number][])
  const events = filters.map(() => new Map<string, string>())
  const start = prior ? 0 : b.audit.opening.block.number + 1,
    end = prior ? b.audit.opening.block.number : b.audit.closing.block.number
  const historical = prior ? new Map<string, Log>() : undefined
  const key = (l: Log) => hash(l.transactionHash) + '/' + hexInt(l.logIndex)
  const signature = (l: Log) =>
    digest(canonical([l.blockNumber, l.blockHash, l.transactionIndex, l.address, l.topics, l.data]))
  for (const ref of prior?.refs ?? b.logPages ?? []) {
    const capture = db.get(ref)
    requireFact(
      capture.captured >= (prior ? b.audit.opening.block.at : b.audit.closing.block.at),
      'PREMATURE_LOGS',
    )
    const params = object(JSON.parse(capture.request)).params
    requireFact(Array.isArray(params) && params.length === 1, 'LOG_QUERY')
    const q = object(params[0]),
      filter = filters.findIndex((f) => canonical(q.topics) === canonical(f))
    const first = hexInt(String(q.fromBlock)),
      last = hexInt(String(q.toBlock))
    requireFact(filter >= 0 && first >= start && last >= first && last <= end, 'LOG_FILTER')
    const pages = rpc(db, ref, 'B', 'eth_getLogs', [
      { fromBlock: hex(first), toBlock: hex(last), topics: filters[filter] },
    ])
    requireFact(Array.isArray(pages), 'LOG_RESULT')
    ranges[filter].push([first, last])
    for (const item of pages) {
      const l = object(item) as Log,
        h = hexInt(l.blockNumber),
        id = key(l)
      requireFact(
        h >= first &&
          h <= last &&
          !l.removed &&
          matchesFilter(l, filters[filter]) &&
          !events[filter].has(id) &&
          db.block(h)?.hash === l.blockHash,
        'LOG_FORK_OR_DUPLICATE',
      )
      events[filter].set(id, signature(l))
      if (historical) historical.set(id, l)
    }
  }
  const complete = ranges.every((list) => {
    let next = start
    for (const [first, last] of list.sort((a, b) => a[0] - b[0])) {
      if (first !== next) return false
      next = last + 1
    }
    return next === end + 1
  })
  if (complete && prior && historical)
    for (const [id, l] of historical) {
      for (const [i, filter] of filters.entries())
        if (matchesFilter(l, filter))
          requireFact(events[i].get(id) === signature(l), 'PREHISTORY_CONFLICT')
      prior.accept(l)
    }
  return {
    complete,
    concernsWallet(log: Log) {
      return filters.some((f) => matchesFilter(log, f))
    },
    receipt(raw: RpcReceipt) {
      if (!complete) return
      for (const l of raw.logs)
        for (const [i, f] of filters.entries())
          if (matchesFilter(l, f)) {
            const id = key(l)
            requireFact(events[i].get(id) === signature(l), 'LOG_RECEIPT_DIFFERENCE')
            events[i].delete(id)
          }
    },
    finish() {
      requireFact(!complete || events.every((s) => !s.size), 'MISSING_RECEIPT')
    },
  }
}

function checkOfficial(db: Archive, row: Audit['official'][number], period: Audit['period']) {
  const ref = db.get(row.evidence)
  const url = new URL(ref.request, 'https://data-api.polymarket.com')
  requireFact(
    ref.upstream === 'data-api.polymarket.com' &&
      ref.source === 'A' &&
      url.origin === 'https://data-api.polymarket.com' &&
      url.pathname + url.search === ref.request,
    'OFFICIAL_SOURCE',
  )
  const raw = db.body(row.evidence)
  if (row.field === 'leaderboard') {
    const user = url.searchParams.get('user')
    requireFact(
      url.pathname === '/v2/leaderboard' &&
        url.searchParams.get('time_period') === period &&
        (!user || user === row.wallet),
      'OFFICIAL_BOARD',
    )
    const data = user ? walletStanding(raw, row.wallet) : leaderboard(raw, row.wallet, period)
    requireFact(data.value === atoms(row.value), 'OFFICIAL_AMOUNT')
  } else {
    requireFact(
      url.pathname === '/v2/user-pnl' &&
        url.searchParams.get('user') === row.wallet &&
        row.field !== 'user-pnl',
      'OFFICIAL_SERIES',
    )
    const curve = pnlEndpoints(raw, row)
    requireFact(
      curve.coverage === 'BOUNDARIES_ONLY' &&
        curve.deltas[row.field] === atoms(row.value) &&
        curve.start?.block === row.openingBlock &&
        curve.end?.block === row.closingBlock,
      'OFFICIAL_AMOUNT',
    )
  }
}

// Pre-period inventory is a separate assertion from period transaction
// coverage. A dormant position missing on both reported ends would otherwise
// balance perfectly while omitting its entire gain or loss.
function inventoryCoverage(db: Archive, b: Bundle, issuers: Map<string, string>, now: number) {
  const { opening, wallet } = b.audit
  if (opening.block.number === 0) return b.audit.period === 'all'
  const history = b.prehistory
  if (!history) return false
  if ('checkpoint' in history) {
    const row = db.sql
      .prepare(
        `SELECT c.snapshot,a.input,a.result,a.checked,i.bundle,i.digest FROM checkpoints c
      JOIN assessments a ON a.id=c.assessment JOIN inputs i ON i.assessment=a.id
      WHERE c.assessment=? AND c.wallet=? AND c.height=? AND c.block_hash=? AND c.version=?
      AND a.status='VERIFIED' AND a.revoked IS NULL AND a.cutoff=?`,
      )
      .get(history.checkpoint, wallet, opening.block.number, opening.block.hash, version, b.audit.start)
    requireFact(
      row &&
        Number(row.checked) <= now &&
        row.snapshot === canonical(opening) &&
        assessmentId(String(row.input), String(row.result), String(row.digest)) === history.checkpoint,
      'OPENING_CHECKPOINT',
    )
    const previous: Bundle = JSON.parse(String(row.bundle))
    requireFact(
      inputDigest(previous) === row.digest && canonical(previous.audit) === row.input,
      'CHECKPOINT_INPUT',
    )
    const report = JSON.parse(String(row.result))
    // Result JSON stores integer strings. Compare snapshot identities with
    // the persisted raw input, lots and independent moving basis.
    requireFact(
      report.status === 'VERIFIED' &&
        report.range.end === b.audit.start &&
        previous.audit.closing.block.hash === opening.block.hash,
      'CHECKPOINT_REPORT',
    )
    requireFact(canonical(continuation(previous.audit, report)) === row.snapshot, 'CHECKPOINT_CONTENT')
    return true
  }
  const amounts = new Map<string, bigint>()
  let unknown = false
  const coverage = chainCoverage(db, b, {
    refs: history.logPages,
    accept: (l) => {
      const height = hexInt(l.blockNumber)
      const active = b.registry.filter((c) => c.start <= height && height <= c.through)
      const decoded = decodeEvents([l], active)
      if (decoded.unsupported.length) unknown = true
      for (const m of decoded.transfers) {
        bindIssuer(issuers, m.asset, m.contract)
        const n = atoms(m.quantity, false)
        if (m.from === wallet) add(amounts, m.asset, -n)
        if (m.to === wallet) add(amounts, m.asset, n)
      }
    },
  })
  if (!coverage.complete || unknown) return false
  const claimed = new Map(opening.balances.map((v) => [v.asset, atoms(v.quantity, false)]))
  requireFact(!differences(amounts, claimed).length, 'PREHISTORY_BALANCE')
  return true
}
