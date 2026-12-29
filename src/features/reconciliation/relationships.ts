import { abs, address, atoms, hash, integer, point, requireFact } from './amount'
import { isCash, isToken } from './model'
import type { EvidenceCheck, Report } from './verify'
import type { Consumption } from './inventory'

export type Edge = {
  tx: string
  at: number
  from: string
  to: string
  asset: string
  quantity: string
  // Transfer mark is for the full quantity. No fair value is inferred from
  // a coincidental opposite cash transfer in the same block.
  fair?: string
  evidence: string
  sources?: Consumption[]
  fromStatus?: string
  toStatus?: string
  mirror?: 'SINGLE' | 'PAIRED' | 'AMBIGUOUS'
}

// Kosaraju's two passes avoid a reachability walk per wallet and avoid
// recursion limits. Membership is a signal only, never proof of ownership.
function cycleMembers(graph: Map<string, Set<string>>) {
  const reverse = new Map<string, Set<string>>()
  for (const [a, targets] of graph)
    for (const b of targets) {
      const incoming = reverse.get(b) ?? new Set<string>()
      incoming.add(a)
      reverse.set(b, incoming)
    }
  const seen = new Set<string>(),
    order: string[] = []
  for (const start of graph.keys()) {
    if (seen.has(start)) continue
    const stack: [string, boolean][] = [[start, false]]
    while (stack.length) {
      const [n, done] = stack.pop()!
      if (done) {
        order.push(n)
        continue
      }
      if (seen.has(n)) continue
      seen.add(n)
      stack.push([n, true])
      for (const target of graph.get(n) ?? []) if (!seen.has(target)) stack.push([target, false])
    }
  }
  const loops = new Set<string>()
  seen.clear()
  while (order.length) {
    const start = order.pop()!
    if (seen.has(start)) continue
    const stack = [start],
      component = []
    while (stack.length) {
      const n = stack.pop()!
      if (seen.has(n)) continue
      seen.add(n)
      component.push(n)
      for (const target of reverse.get(n) ?? []) if (!seen.has(target)) stack.push(target)
    }
    if (component.length > 1) for (const n of component) loops.add(n)
  }
  return loops
}
export function relationships(edges: Edge[]) {
  const paths = new Map<string, Set<string>>()
  const transfers = new Map<
    string,
    {
      from: string
      to: string
      asset: string
      count: number
      quantity: bigint
      first: number
      last: number
    }
  >()
  const byTx = new Set<string>()
  const received = new Map<string, Set<string>>()
  const records = []
  for (const e of edges) {
    address(e.from)
    address(e.to)
    hash(e.tx)
    integer(e.at, 1)
    requireFact(
      e.from !== e.to &&
        e.evidence &&
        (isCash(e.asset) || isToken(e.asset)) &&
        atoms(e.quantity, false) > 0n,
      'TRANSFER_EDGE',
    )
    const key = [e.from, e.to, e.asset].join('/')
    const item = transfers.get(key) ?? {
      from: e.from,
      to: e.to,
      asset: e.asset,
      count: 0,
      quantity: 0n,
      first: e.at,
      last: e.at,
    }
    item.quantity += atoms(e.quantity)
    item.count++
    item.first = Math.min(item.first, e.at)
    item.last = Math.max(item.last, e.at)
    transfers.set(key, item)
    const out = paths.get(e.from) ?? new Set()
    out.add(e.to)
    paths.set(e.from, out)
    if (isCash(e.asset)) byTx.add([e.tx, e.from, e.to].join('/'))
    else {
      const peers = received.get(e.to) ?? new Set()
      peers.add(e.from)
      received.set(e.to, peers)
    }
  }
  const loop = cycleMembers(paths)
  for (const e of edges) {
    let gain: bigint | null = null
    if (
      e.fair !== undefined &&
      e.sources?.length &&
      e.sources.every((s) => s.cost !== null) &&
      e.sources.reduce((n, s) => n + s.quantity, 0n) === atoms(e.quantity)
    )
      gain = atoms(e.fair, false) - e.sources.reduce((n, s) => n + s.cost!, 0n)
    records.push({
      ...e,
      oppositeCash: !isCash(e.asset) && byTx.has([e.tx, e.to, e.from].join('/')),
      boughtRecently: e.sources?.some(
        (s) => s.origin?.kind === 'BUY' && e.at >= s.at && e.at - s.at <= 3600,
      )
        ? true
        : e.sources?.length && e.sources.every((s) => s.origin?.kind === 'BUY')
          ? false
          : null,
      gainAtTransfer: gain,
    })
  }
  return {
    records,
    links: [...transfers.values()],
    cycles: [...loop].sort(),
    concentrations: [...received]
      .filter(([, v]) => v.size >= 3)
      .map(([wallet, v]) => ({ wallet, sources: v.size })),
  }
}

// Consolidation requires evidence of control AND matching transfer edges.
// Source cost is reported for attribution; it is never a second cash debit.
export function consolidate(reports: Report[], control: string, check: EvidenceCheck) {
  requireFact(reports.length >= 2 && check(control, 'ownership'), 'OWNERSHIP_UNPROVEN')
  const accounts = new Map(reports.map((r) => [r.wallet, r]))
  requireFact(accounts.size === reports.length, 'DUPLICATE_ACCOUNT')
  type Part = {
    from: string
    to: string
    fair: bigint
    outgoing: boolean
    basis: bigint | null
    carried: bigint | null
    trace: Consumption[]
  }
  const pending = new Map<string, Part[]>()
  const cash = new Map<string, number>()
  let eliminatedCash = 0n,
    eliminatedPositions = 0n
  const transfers = []
  let net = 0n
  for (const r of reports) {
    const first = reports[0]
    requireFact(
      r.status === 'VERIFIED' &&
        r.range.start === first.range.start &&
        r.range.end === first.range.end &&
        r.range.openingBlock.hash === first.range.openingBlock.hash &&
        r.range.closingBlock.hash === first.range.closingBlock.hash,
      'INCOMPATIBLE_SCOPE',
    )
    net += point(r.ledger.nav)!
    for (const entry of r.ledger.cashTransfers) {
      requireFact(entry.counterparty, 'UNKNOWN_CASH_OWNER')
      if (!accounts.has(entry.counterparty)) continue
      const outgoing = entry.gross < 0n
      const from = outgoing ? r.wallet : entry.counterparty,
        to = outgoing ? entry.counterparty : r.wallet
      requireFact(from !== to, 'SELF_TRANSFER')
      const key = [entry.tx, entry.at, from, to, entry.asset, abs(entry.gross)].join('/')
      cash.set(key, (cash.get(key) ?? 0) + (outgoing ? -1 : 1))
      if (outgoing) eliminatedCash -= entry.gross
    }
    for (const t of r.ledger.transfers) {
      if (!t.counterparty || !accounts.has(t.counterparty)) continue
      requireFact(t.classification === 'internal' && t.fairValue !== null, 'INTERNAL_ATTRIBUTION')
      const outgoing = t.quantity < 0n
      const from = outgoing ? r.wallet : t.counterparty,
        to = outgoing ? t.counterparty : r.wallet
      const key = [t.tx, t.at, from, to, t.token, abs(t.quantity), t.fairValue].join('/')
      const parts = pending.get(key) ?? []
      const prior = parts[0]
      if (!prior || prior.outgoing === outgoing) {
        parts.push({
          from,
          to,
          fair: t.fairValue,
          outgoing,
          basis: t.sourceCost,
          carried: t.carriedCost,
          trace: t.sources,
        })
        pending.set(key, parts)
      } else {
        requireFact(prior.outgoing !== outgoing && prior.fair === t.fairValue, 'UNMATCHED_TRANSFER')
        const basis = outgoing ? t.sourceCost : prior.basis
        const inbound = outgoing ? prior.basis : t.sourceCost
        requireFact(
          basis !== null &&
            [t.carriedCost, prior.carried, inbound].every((n) => n === null || n === basis),
          'CARRY_MISMATCH',
        )
        transfers.push({
          from,
          to,
          tx: t.tx,
          token: t.token,
          quantity: abs(t.quantity),
          basis,
          trace: outgoing ? t.sources : prior.trace,
        })
        eliminatedPositions += t.fairValue
        parts.shift()
        if (!parts.length) pending.delete(key)
      }
    }
  }
  requireFact(pending.size === 0 && [...cash.values()].every((n) => n === 0), 'UNMATCHED_TRANSFER')
  return { economic: net, transfers, control, eliminatedCash, eliminatedPositions }
}

export function transferScenarios(
  value: bigint | null,
  alternatives: { fair: bigint | null; paid: bigint | null; sourceBasis: bigint | null },
) {
  const difference = (cost: bigint | null) => (value === null || cost === null ? null : value - cost)
  return {
    external: difference(alternatives.fair),
    purchase: difference(alternatives.paid),
    commonControl: difference(alternatives.sourceBasis),
  }
}

// Each side of a mirrored transfer is a sighting, not a second flow. Pair
// only unique legs. An ambiguous split remains visible at its original
// multiplicity, but receives no inferred lot identity.
export function traceReports(reports: Report[]) {
  requireFact(
    reports.length > 0 && new Set(reports.map((r) => r.wallet)).size === reports.length,
    'DUPLICATE_ACCOUNT',
  )
  type Part = { edge: Edge; transfer?: Report['ledger']['transfers'][number] }
  const first = reports[0]
  const all = new Map<string, { sent: Part[]; received: Part[] }>()
  const unknown: { wallet: string; tx: string; entry: number; reason: string }[] = []
  for (const r of reports) {
    requireFact(
      r.version === first.version &&
        r.period === first.period &&
        r.range.start === first.range.start &&
        r.range.end === first.range.end &&
        r.range.openingBlock.hash === first.range.openingBlock.hash &&
        r.range.closingBlock.hash === first.range.closingBlock.hash,
      'INCOMPATIBLE_SCOPE',
    )
    for (const item of [...r.ledger.cashTransfers, ...r.ledger.transfers]) {
      const peer = item.counterparty
      if (!peer || peer === r.wallet) {
        unknown.push({
          wallet: r.wallet,
          tx: item.tx,
          entry: item.index,
          reason: 'COUNTERPARTY_UNPROVEN',
        })
        continue
      }
      const { tx, at, evidence } = item
      function addLeg(asset: string, q: bigint, transfer?: Part['transfer']) {
        const from = q > 0n ? peer! : r.wallet,
          to = q > 0n ? r.wallet : peer!
        const quantity = String(abs(q))
        const key = [tx, from, to, at, asset, quantity].join('/')
        const group = all.get(key) ?? { sent: [], received: [] }
        const side = q > 0n ? group.received : group.sent
        const edge: Edge = {
          tx,
          from,
          to,
          at,
          asset,
          quantity,
          evidence,
          ...(q > 0n ? { toStatus: r.status } : { fromStatus: r.status }),
        }
        if (transfer && q < 0n) edge.sources = transfer.sources
        if (transfer && transfer.fairValue !== null) edge.fair = String(transfer.fairValue)
        side.push({ edge, transfer })
        all.set(key, group)
      }
      if ('gross' in item) addLeg(item.asset, item.gross)
      else {
        addLeg(item.token, item.quantity, item)
        if (item.considerationAsset && item.paid !== null)
          addLeg(item.considerationAsset, item.quantity > 0n ? -item.paid : item.paid)
      }
    }
  }
  const edges: Edge[] = [],
    attribution = []
  for (const { sent, received } of all.values()) {
    const ambiguous = sent.length > 1 || received.length > 1
    for (let i = 0; i < Math.max(sent.length, received.length); i++) {
      const left = sent[i],
        right = received[i],
        edge = { ...(left ?? right).edge }
      edge.mirror = ambiguous ? 'AMBIGUOUS' : left && right ? 'PAIRED' : 'SINGLE'
      if (right) edge.toStatus = right.edge.toStatus
      if (ambiguous) {
        delete edge.sources
        delete edge.fair
      }
      edges.push(edge)
      if (isCash(edge.asset)) continue
      const seller = left?.transfer,
        buyer = right?.transfer
      const a = seller?.fairValue ?? null,
        b = buyer?.fairValue ?? null
      const fairConflict = a !== null && b !== null && a !== b
      if (fairConflict) delete edge.fair
      const fair = ambiguous || fairConflict ? null : (a ?? b)
      const cost = ambiguous ? null : (seller?.sourceCost ?? null)
      const paid = ambiguous ? null : (buyer?.paid ?? null)
      const interruption = ambiguous
        ? 'AMBIGUOUS_LEGS'
        : fairConflict
          ? 'DIFFERENT_MARKS'
          : !seller
            ? 'SOURCE_NOT_REPLAYED'
            : cost === null
              ? 'MISSING_BASIS'
              : !buyer
                ? 'RECEIVER_NOT_REPLAYED'
                : seller.sources.some((s) => s.origin?.kind !== 'BUY')
                  ? 'NON_PURCHASE_OR_OPAQUE_OPENING'
                  : null
      attribution.push({
        tx: edge.tx,
        at: edge.at,
        from: edge.from,
        to: edge.to,
        token: edge.asset,
        quantity: edge.quantity,
        mirror: edge.mirror,
        interruption,
        sourceFifo: cost,
        sourceAverage: ambiguous ? null : (seller?.averageCost ?? null),
        sourceLots: ambiguous ? null : (seller?.sources ?? null),
        paid,
        fair,
        recordedSource: ambiguous ? null : (buyer?.sourceCost ?? null),
        platform: ambiguous ? null : (buyer?.platformCost ?? null),
        carried: ambiguous ? null : (buyer?.carriedCost ?? null),
        recipientClassification: ambiguous ? null : (buyer?.classification ?? null),
        conditionalAtMark: transferScenarios(fair, { fair, paid, sourceBasis: cost }),
        sourceEvidence: left?.edge.evidence ?? null,
        recipientEvidence: right?.edge.evidence ?? null,
      })
    }
  }
  return {
    period: first.period,
    range: first.range,
    wallets: reports.map((r) => ({ wallet: r.wallet, status: r.status })),
    ...relationships(edges),
    attribution,
    unknown,
    ownershipInferred: false,
    rankingEligible: false,
  }
}
