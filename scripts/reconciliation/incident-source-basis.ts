// Offline second pass over three independently pinned projections. No endpoint,
// archive writes, wallet access, or publication path. Inputs are uncompressed LF JSONL.
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atoms, integer, requireFact } from '@/features/reconciliation/amount'
import { Inventory } from '@/features/reconciliation/inventory'
import { incident } from './xtx'

const sourceCount = 19
const expectedPairs = 100824
const selectorDigest = 'b6e95331d9f2c0eec32faa99a5cbb9db8b7fe00ebe3fe0154f692a782f96990c'
const maxLine = 4 * 1024 * 1024
const maxBytes = 160 * 1024 * 1024
const kinds = new Set(['buy', 'otherReceipt', 'peerReceipt', 'otherDispatch', 'peerDispatch', 'toWallet'])
const digits = (x: unknown) => {
  requireFact(typeof x === 'string', 'AMOUNT')
  return atoms(x, false)
}
const natural = (x: unknown) => {
  requireFact(typeof x === 'number', 'INTEGER')
  return integer(x)
}
function tuple(x: unknown, n: number): unknown[] {
  requireFact(Array.isArray(x) && x.length === n, 'TUPLE')
  return x
}
function order(position: number[], previous: number[]) {
  for (let i = 0; i < position.length; i++)
    if (position[i] !== previous[i]) return position[i] > previous[i]
  return false
}
function sums() {
  return {
    acquired: 0n,
    knownCost: 0n,
    unattributedIngress: 0n,
    toWallet: 0n,
    otherDisposals: 0n,
    deliveryLegs: 0,
    fifoCovered: 0n,
    fifoUnpriced: 0n,
    fifoCost: 0n,
    averageCovered: 0n,
    averageUnpriced: 0n,
    averageCost: 0n,
    knownOtherDisposalBasis: 0n,
    knownClosingBasis: 0n,
  }
}
type Pool = ReturnType<typeof sums>
type Selector = {
  issuer: 'ctf' | 'manager'
  peer: number
  id: bigint
  sent: bigint
  open: bigint
  close: bigint
}

function summarize(p: Pool) {
  const { fifoCost, averageCost, ...flow } = p
  requireFact(
    p.toWallet === p.fifoCovered + p.fifoUnpriced && p.toWallet === p.averageCovered + p.averageUnpriced,
    'QUANTITY',
  )
  requireFact(p.knownCost === fifoCost + p.knownOtherDisposalBasis + p.knownClosingBasis, 'BASIS')
  return {
    ...flow,
    coveredFifoCost: fifoCost,
    allFifoCost: p.fifoUnpriced ? null : fifoCost,
    coveredAverageCost: averageCost,
    allAverageCost: p.averageUnpriced ? null : averageCost,
  }
}

// The two passes use the project's integer allocation, independently of the
// decimal calculation. Never infer a fee by subtracting two rounded lot costs.
function consume(input: Selector, entries: unknown[], net: Pool, gross: Pool) {
  const { open, close, sent, peer, issuer, id } = input
  const asset = issuer + '/' + String(id)
  const allIn = new Inventory(String(peer), [], incident.start)
  const principal = new Inventory(String(peer), [], incident.start)
  const books = [
    { book: allIn, totals: net },
    { book: principal, totals: gross },
  ]
  for (const { book } of books) if (open) book.buy(asset, open, null, incident.start, 'UNPRICED_OPEN')
  let prior = [0, 0, 0, 0],
    at = 0,
    total = 0n
  for (const raw of entries) {
    const [h, t, l, j, clock, kind, x, y, z] = tuple(raw, 9)
    const key = [h, t, l, j].map(natural),
      ts = natural(clock)
    requireFact(
      key[0] > incident.claimedOpening &&
        key[0] <= incident.claimedClosing &&
        ts > incident.start &&
        ts <= incident.end &&
        order(key, prior) &&
        (key[0] === prior[0] ? ts === at : ts > at),
      'ORDER',
    )
    prior = key
    at = ts
    const q = digits(x),
      p = digits(y),
      fee = digits(z)
    requireFact(
      typeof kind === 'string' &&
        kinds.has(kind) &&
        q > 0n &&
        (kind === 'buy' ? p > 0n : p === 0n && fee === 0n),
      'MOVEMENT',
    )
    if (kind === 'buy' || kind === 'otherReceipt' || kind === 'peerReceipt') {
      for (const { book, totals } of books) {
        const cost = kind === 'buy' ? (book === allIn ? p + fee : p) : null
        book.buy(asset, q, cost, ts, key.join('/'))
        totals.acquired += q
        if (cost === null) totals.unattributedIngress += q
        else totals.knownCost += cost
      }
      continue
    }
    if (kind === 'toWallet') total += q
    for (const { book, totals } of books) {
      const taken = book.take(asset, q)
      if (kind === 'toWallet') {
        totals.deliveryLegs++
        totals.toWallet += q
        if (taken.average === null) totals.averageUnpriced += q
        else {
          totals.averageCovered += q
          totals.averageCost += taken.average
        }
        for (const part of taken.sources) {
          requireFact(part.at <= ts, 'FUTURE_LOT')
          if (part.cost === null) totals.fifoUnpriced += part.quantity
          else {
            totals.fifoCovered += part.quantity
            totals.fifoCost += part.cost
          }
        }
      } else {
        totals.otherDisposals += q
        for (const part of taken.sources)
          if (part.cost !== null) totals.knownOtherDisposalBasis += part.cost
      }
    }
  }
  requireFact(total === sent, 'DELIVERIES')
  for (const { book, totals } of books) {
    requireFact(book.size(asset) === close, 'CLOSING')
    for (const lot of book.totals().lots) if (lot.cost !== null) totals.knownClosingBasis += lot.cost
  }
}

function readSelector(previous: Selector | undefined, raw: unknown): Selector {
  const [role, owner, token, amount] = tuple(raw, 4)
  const peer = natural(owner),
    id = digits(token),
    sent = digits(amount)
  requireFact(
    (role === 'ctf' || role === 'manager') && peer < sourceCount && id > 0n && sent > 0n,
    'SELECTOR',
  )
  if (previous) {
    const a = previous
    requireFact(
      role > a.issuer || (role === a.issuer && (peer > a.peer || (peer === a.peer && id > a.id))),
      'DUPLICATE_OR_UNSORTED',
    )
  }
  return { issuer: role, peer, id, sent, open: 0n, close: 0n }
}
async function* lines(input: AsyncIterable<Uint8Array>) {
  let bytes = 0,
    carry = Buffer.alloc(0)
  for await (const chunk of input) {
    bytes += chunk.length
    requireFact(bytes <= maxBytes, 'INPUT_SIZE')
    const data = Buffer.concat([carry, chunk])
    let start = 0
    for (;;) {
      const n = data.indexOf(10, start)
      if (n === -1) break
      requireFact(n - start <= maxLine && n > start, 'LINE_SIZE')
      yield data.subarray(start, n + 1)
      start = n + 1
    }
    requireFact(data.length - start <= maxLine, 'LINE_SIZE')
    carry = Buffer.from(data.subarray(start))
  }
  requireFact(!carry.length, 'FINAL_NEWLINE')
}

// The exported function also accepts small projections for deterministic tests.
// Only the CLI requires the observed incident selector set and transfer totals.
export async function sourceAllocation(input: AsyncIterable<Uint8Array>, pins: string[], pairs: number) {
  requireFact(
    pins.length === 3 && pins.every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)),
    'PINS',
  )
  requireFact(integer(pairs, 1) <= expectedPairs, 'PAIR_COUNT')
  const selected: Selector[] = []
  const net = sums(),
    gross = sums()
  let stage = 0,
    row = 0,
    digest = createHash('sha256'),
    opening = 0n,
    closing = 0n
  for await (const line of lines(input)) {
    requireFact(stage < 3, 'EXCESS')
    digest.update(line)
    const txt = line.toString('utf8', 0, line.length - 1)
    // Round-trip rejects extra spaces, duplicate keys and rounded JSON numbers.
    const raw: unknown = JSON.parse(txt)
    requireFact(JSON.stringify(raw) === txt, 'NON_CANONICAL')
    if (stage === 0) selected.push(readSelector(selected.at(-1), raw))
    else if (stage === 1) {
      const [a, b] = tuple(raw, 2)
      opening += selected[row].open = digits(a)
      closing += selected[row].close = digits(b)
    } else {
      const [i, entries] = tuple(raw, 2)
      requireFact(i === row && Array.isArray(entries) && entries.length > 0, 'MOVEMENT_INDEX')
      consume(selected[row], entries, net, gross)
    }
    if (++row === pairs) {
      requireFact(digest.digest('hex') === pins[stage], 'DIGEST')
      stage++
      row = 0
      digest = createHash('sha256')
    }
  }
  requireFact(stage === 3 && !row, 'MISSING')
  requireFact(opening + net.acquired === net.toWallet + net.otherDisposals + closing, 'FLOW')
  return {
    scope: 'SOURCE_PROJECTION_ONLY',
    decision: 'D',
    status: 'INCOMPLETE',
    eligible: false,
    recipientCost: null,
    fairValue: null,
    commonControl: null,
    profit: null,
    sourceHistoryComplete: false,
    networkRequests: 0,
    pins,
    units: 'integer micro-units',
    policy: 'allocate integer remainder to the last withdrawal',
    pairs,
    opening,
    closing,
    withFees: summarize(net),
    principalOnly: summarize(gross),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const pins = process.argv.slice(2)
    requireFact(pins[0] === selectorDigest, 'SELECTOR_SCOPE')
    const report = await sourceAllocation(process.stdin, pins, expectedPairs)
    requireFact(
      report.withFees.toWallet === 9107300204598n && report.withFees.deliveryLegs === 148293,
      'SCOPE',
    )
    console.log(JSON.stringify(report, (_, v) => (typeof v === 'bigint' ? String(v) : v)))
  } catch {
    console.log(
      JSON.stringify({
        scope: 'SOURCE_PROJECTION_ONLY',
        status: 'INVALID_INPUT',
        eligible: false,
        profit: null,
      }),
    )
    process.exitCode = 1
  }
}
