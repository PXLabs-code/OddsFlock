import {
  SCALE,
  atoms,
  exact,
  hash,
  integer,
  max,
  min,
  plus,
  point,
  requireFact,
  type Bounds,
} from './amount'
import {
  isCash,
  isToken,
  type Block,
  type Exclusive,
  type Mark,
  type Quote,
  type Snapshot,
} from './model'

type Method = 'PAYOUT' | 'MID' | 'LAST' | 'BID' | 'CONTRACT' | 'BOUNDED' | 'ESTIMATED' | 'UNPRICED'
export type Valuation = {
  token: string
  quantity: bigint
  method: Method
  value: Bounds
  price?: bigint
  estimated?: bigint
  numerator?: bigint
  denominator?: bigint
  reason?: string
  evidence?: string
  quote?: Quote
  spread?: bigint
  midpoint?: bigint
  estimate?: Mark['estimate']
  lower?: bigint
  upper?: bigint
}
const maxAge = 900
const maxSpread = 50_000n
const ceil = (q: bigint, p: bigint) => (q * p + SCALE - 1n) / SCALE
function price(raw: string) {
  const p = atoms(raw, false)
  requireFact(p <= SCALE, 'PRICE_RANGE')
  return p
}
function quoteValue(q: Quote, at: number, size: bigint) {
  integer(q.at, 1)
  integer(q.bucketEnd, q.at)
  integer(q.granularity, 1)
  requireFact(!!q.source && !!q.evidence && ['bid', 'last', 'mid'].includes(q.method), 'QUOTE_SOURCE')
  if (q.at > at || q.bucketEnd > at) return 'FUTURE_BUCKET'
  if (q.granularity > maxAge || at - q.at > maxAge) return 'STALE_PRICE'
  if (atoms(q.liquidity, false) < size) return 'THIN_LIQUIDITY'
  if (q.bucketEnd - q.at > q.granularity) return 'INCONSISTENT_BUCKET'
  const bid = q.bid === undefined ? null : price(q.bid)
  const ask = q.ask === undefined ? null : price(q.ask)
  const last = q.last === undefined ? null : price(q.last)
  const spread = bid === null || ask === null ? undefined : ask - bid
  if (spread !== undefined && (spread < 0n || spread > maxSpread)) return 'UNRELIABLE_SPREAD'
  if (q.method === 'mid' && bid !== null && ask !== null && (bid + ask) % 2n) return 'MIDPOINT_PRECISION'
  if (
    q.method === 'last' &&
    last !== null &&
    ((bid !== null && last < bid) || (ask !== null && last > ask))
  )
    return 'LAST_OUTSIDE_BOOK'
  const midpoint = bid === null || ask === null ? undefined : (bid + ask) / 2n
  const p = q.method === 'bid' ? bid : q.method === 'last' ? last : midpoint
  if (p == null) return 'MISSING_QUOTE_FIELD'
  if (p === 0n || p === SCALE) return 'ENDPOINT_WITHOUT_PAYOUT'
  return { price: p, midpoint, spread }
}

// A block's timestamp can be shared by later blocks. Payout rights depend on
// both the block and time; a future resolution never repairs a historical gap.
export function markAt(token: string, size: bigint, b: Block, at: number, m?: Mark): Valuation {
  requireFact(isToken(token) && size > 0n && (!m || m.token === token), 'MARK_TOKEN')
  const row = { token, quantity: size }
  let reason = m?.missing || 'NO_EVIDENCE'
  const resolved = (m?.resolutions ?? []).filter((r) => {
    integer(r.block.number, 1)
    integer(r.block.at, 1)
    hash(r.block.hash)
    if (r.block.number > b.number || r.block.at > at) {
      reason = 'LATER_RESOLUTION'
      return false
    }
    requireFact(
      r.block.at <= b.at &&
        (r.block.number !== b.number || (r.block.hash === b.hash && r.block.at === b.at)),
      'RESOLUTION_FORK',
    )
    return true
  })
  if (resolved.length) {
    const { numerator, denominator, evidence } = resolved[0]
    const n = atoms(numerator, false),
      d = atoms(denominator, false)
    requireFact(
      !!evidence &&
        d > 0n &&
        n <= d &&
        resolved.every(
          (r) =>
            atoms(r.denominator, false) > 0n &&
            atoms(r.numerator, false) * d === n * atoms(r.denominator, false),
        ),
      'PAYOUT_CONFLICT',
    )
    return {
      ...row,
      method: 'PAYOUT',
      numerator: n,
      denominator: d,
      value: exact((size * n) / d),
      evidence,
    }
  }
  let best: Valuation | undefined
  let latest: number | undefined,
    rejected = false
  for (const q of [...(m?.quotes ?? [])].sort((a, b) => b.at - a.at)) {
    if (latest !== undefined && q.at < latest) break
    const got = quoteValue(q, at, size)
    // An older deep book cannot repair a subsequent collapse of liquidity.
    // Buckets not yet available as of the cutoff are outside this comparison.
    if (got === 'FUTURE_BUCKET') {
      if (latest === undefined) reason = got
      continue
    }
    latest = q.at
    if (typeof got === 'string') {
      rejected = true
      reason = got
      continue
    }
    const p = got.price
    requireFact(!best || p === best.price, 'QUOTE_CONFLICT')
    best = {
      ...row,
      ...got,
      method: q.method === 'mid' ? 'MID' : q.method === 'last' ? 'LAST' : 'BID',
      quote: q,
      value: exact((size * p) / SCALE),
      lower: p,
      upper: p,
      evidence: q.evidence,
    }
  }
  if (best && !rejected) return best
  const c = m?.bound
  if (c && integer(c.at, 1) <= at) {
    const lower = price(c.low),
      upper = price(c.high)
    requireFact(!!c.evidence && lower <= upper, 'CONTRACT_BOUND')
    return {
      ...row,
      method: lower === upper ? 'CONTRACT' : 'BOUNDED',
      lower,
      upper,
      reason,
      evidence: c.evidence,
      value: {
        low: (size * lower) / SCALE,
        high: lower === upper ? (size * upper) / SCALE : ceil(size, upper),
      },
    }
  }
  const e = m?.estimate
  if (e && integer(e.at, 1) <= at) {
    const p = price(e.price),
      lower = price(e.low),
      upper = price(e.high)
    requireFact(
      lower <= p && p <= upper && e.method && e.source && e.evidence && e.assumption,
      'UNSUPPORTED_ESTIMATE',
    )
    // Assumed error bars are not hard bounds.
    return {
      ...row,
      method: 'ESTIMATED',
      estimate: e,
      estimated: (size * p) / SCALE,
      value: { low: 0n, high: null },
      reason,
      evidence: e.evidence,
    }
  }
  return { ...row, method: 'UNPRICED', reason, value: { low: 0n, high: null } }
}

// Solve the weighted payout interval under sum(p_i)=1 (or <=1). It is
// incorrect to add the individual maxima of mutually exclusive outcomes.
function portfolioBound(
  group: Exclusive,
  rows: Map<string, Valuation>,
  mode: 'compatibility' | 'contract' | 'missing',
): Bounds {
  const parts = group.tokens.map((token) => {
    const r = rows.get(token)
    // A quoted bid or midpoint is not a payout ratio. It may disprove
    // consistency with an exclusive set, never fix an unquoted payout.
    const market = !!r?.quote && mode !== 'compatibility'
    const lower = market ? 0n : (r?.lower ?? 0n),
      upper = market ? SCALE : (r?.upper ?? SCALE)
    const q = r && (mode !== 'missing' || point(r.value) === null) ? r.quantity : 0n
    if (r?.method === 'PAYOUT') {
      const n = r.numerator! * SCALE,
        d = r.denominator!
      requireFact(!group.gridEvidence || n % d === 0n, 'PAYOUT_GRID_CONFLICT')
      return { q, lower: n / d, upper: (n + d - 1n) / d }
    }
    return { q, lower, upper }
  })
  const rest = SCALE - parts.reduce((s, p) => s + p.lower, 0n)
  requireFact(rest >= 0n, 'EXCLUSIVE_CONFLICT')
  function extreme(high: boolean) {
    let value = parts.reduce((s, p) => s + p.q * p.lower, 0n),
      left = rest
    if (high || group.exhaustive) {
      for (const p of parts.sort((a, b) => (a.q === b.q ? 0 : a.q < b.q !== high ? -1 : 1))) {
        const take = min(left, p.upper - p.lower)
        value += p.q * take
        left -= take
      }
    }
    requireFact(left === 0n || !group.exhaustive, 'EXCLUSIVE_CONFLICT')
    return value
  }
  const low = extreme(false),
    high = extreme(true)
  // Every individual claim can round down, even for whole shares when
  // e.g. a three-way tie pays 1/3. Subtract at most one atom per extra
  // leg unless the contract proves a micro-price grid.
  const fractional = parts.filter((p) => p.q > 0n && (!group.gridEvidence || p.q % SCALE !== 0n)).length
  return {
    low: max(0n, low / SCALE - BigInt(Math.max(0, fractional - 1))),
    high: low === high ? low / SCALE : (high + SCALE - 1n) / SCALE,
  }
}

export function valueSnapshot(
  snapshot: Snapshot,
  at: number,
  marks: Map<string, Mark>,
  groups: Exclusive[],
) {
  let cash = 0n,
    assets = exact(0n)
  const rows = new Map<string, Valuation>()
  const balances = new Map<string, bigint>()
  for (const b of snapshot.balances) {
    requireFact(!balances.has(b.asset), 'DUPLICATE_BALANCE')
    const q = atoms(b.quantity, false)
    balances.set(b.asset, q)
    if (isCash(b.asset)) cash += q
    else {
      requireFact(isToken(b.asset), 'UNKNOWN_ASSET')
      if (q) rows.set(b.asset, markAt(b.asset, q, snapshot.block, at, marks.get(b.asset)))
    }
  }
  const used = new Set<string>()
  const combinations = []
  for (const g of groups) {
    if (integer(g.at, 1) > at) continue
    requireFact(g.evidence && g.tokens.length > 1 && typeof g.exhaustive === 'boolean', 'GROUP_EVIDENCE')
    for (const token of g.tokens) {
      requireFact(isToken(token) && !used.has(token), 'OVERLAPPING_GROUP')
      used.add(token)
    }
    const members = g.tokens.flatMap((t) => (rows.has(t) ? [rows.get(t)!] : []))
    if (!members.length) continue
    if (g.gridEvidence !== undefined) requireFact(!!g.gridEvidence, 'PAYOUT_GRID_EVIDENCE')
    // Test quote consistency, then solve independently using only contract
    // restrictions, for both the entire holding and the unidentified part.
    portfolioBound(g, rows, 'compatibility')
    const sum = members.reduce((n, r) => plus(n, r.value), exact(0n))
    let value = sum
    if (point(sum) === null) {
      const joint = portfolioBound(g, rows, 'contract')
      const known = members.reduce((n, r) => n + (point(r.value) ?? 0n), 0n)
      const unknown = portfolioBound(g, rows, 'missing')
      value = {
        low: max(joint.low!, max(sum.low!, known + unknown.low!)),
        high: min(joint.high!, min(sum.high ?? joint.high!, known + unknown.high!)),
      }
    }
    requireFact(value.low! <= value.high!, 'GROUP_CONFLICT')
    combinations.push({
      evidence: g.evidence,
      gridEvidence: g.gridEvidence,
      value,
      tokens: g.tokens,
      exhaustive: g.exhaustive,
    })
    assets = plus(assets, value)
  }
  for (const r of rows.values()) if (!used.has(r.token)) assets = plus(assets, r.value)
  const other = atoms(snapshot.otherAssets, false) - atoms(snapshot.liabilities, false)
  const nav = plus(assets, exact(cash + other))
  const prices = [...rows.values()]
  const unpriced = prices.filter((r) => point(r.value) === null)
  const priced = prices.reduce((n, r) => n + (point(r.value) ?? 0n), 0n)
  return {
    cash,
    assets,
    other,
    nav,
    balances,
    prices,
    combinations,
    unpriced: unpriced.length,
    priceCount: prices.length,
    unresolvedValue: {
      low: assets.low === null ? null : assets.low - priced,
      high: assets.high === null ? null : assets.high - priced,
    },
    estimated: unpriced.some((r) => r.method === 'ESTIMATED' && !used.has(r.token)),
    indications: prices.reduce<bigint | null>((s, r) => {
      const x = point(r.value) ?? r.estimated
      return s === null || x == null || (used.has(r.token) && point(r.value) === null) ? null : s + x
    }, 0n),
  }
}
