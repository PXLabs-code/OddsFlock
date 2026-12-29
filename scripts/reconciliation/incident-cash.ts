// Read-only evidence for the incident's two claimed block heights. Never
// seeds the canonical block index, creates an assessment or labels profit.
import { randomInt } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonical, fixed, integer, requireFact } from '@/features/reconciliation/amount'
import { candidates, hexInt } from '@/features/reconciliation/polygon'
import { type Archive, seconds } from './archive'
import { captureDatabase, cooldownReport } from './capture'
import { header, parseUint } from './chain'
import { digest, field, manifestJson, object } from './pages'
import { Reader, SourceFailure, type Options, type Call, type RpcHost } from './public-read'
import { incident } from './xtx'

const hosts: RpcHost[] = ['polygon-bor-rpc.publicnode.com', 'polygon.drpc.org']
const cash = candidates.pUSD
// Receipt version fixes the RPC order. Never infer it from the number of
// responses: a failed v1 probe may stop before the two walks diverge.
const request = (version: 'v1' | 'v2') =>
  canonical({ kind: 'incident-cash/' + version, incident, cash, hosts })
const scope = {
  scope: 'INCIDENT_CANDIDATE_PUSD_ONLY',
  decision: 'D',
  eligible: false,
  profit: null,
  contractReviewed: false,
  completePortfolio: false,
}
const hex = (n: number) => '0x' + integer(n).toString(16)
const selector = '0x70a08231' + incident.wallet.slice(2).padStart(64, '0')
const permitted = new Set([
  'CASH_NETWORK',
  'CASH_BLOCK',
  'CASH_BOUNDARY',
  'CASH_FINALITY',
  'CASH_REORG',
  'CASH_CODE',
  'CASH_DECIMALS',
  'CASH_PROTOCOL',
  'CASH_TIME',
  'CASH_RECEIPT',
  'CASH_PARTIAL',
  'CASH_SCOPE',
  'CASH_USAGE',
  'CASH_BUDGET',
  'REFERENCE',
  'INVALID_HASH',
  'CORRUPT_ARTIFACT',
  'RPC_CHECKPOINT',
  'RPC_PROTOCOL',
  'RPC_ERROR',
  'RPC_RANGE',
  'DUPLICATE_JSON_KEY',
  'INVALID_JSON',
  'INVALID_EVIDENCE',
  'INVALID_UTF8',
  'NO_CODE',
  'STATE_UNAVAILABLE',
  'BODY_SIZE',
  'UNAVAILABLE',
  'TIMEOUT',
  'TLS_REQUIRED',
  'REQUEST_BUDGET',
  'MISSING_HISTORY',
  'RESPONSE_TYPE',
])
function diagnostic(e: unknown) {
  const reason = e instanceof Error ? e.message : ''
  return permitted.has(reason) || /^HTTP_[1-5]\d\d$/.test(reason) ? reason : 'INVALID_EVIDENCE'
}
type RecordSet = {
  refs: string[]
  failedRef: string | null
  reason: string | null
  series: number
  retryAfter: number
}
type Transport = (call: Call) => Promise<unknown>
type Head = ReturnType<typeof header>
type Boundary = {
  before: Head | null
  after: Head | null
  boundaryChecked: boolean
  rechecked: boolean | null
}
function emptyBoundary(): Boundary {
  return { before: null, after: null, boundaryChecked: false, rechecked: null }
}
function emptyHeaders() {
  return {
    chainId: null as number | null,
    finalized: null as Head | null,
    opening: emptyBoundary(),
    closing: emptyBoundary(),
    rangeChecked: false,
  }
}
type HeadersRead = ReturnType<typeof emptyHeaders>

async function endpoint(read: Transport, heads: HeadersRead, legacy: boolean) {
  requireFact(hexInt(field(await read(['eth_chainId', []]))) === incident.chainId, 'CASH_NETWORK')
  heads.chainId = incident.chainId
  const finalized = header(await read(['eth_getBlockByNumber', ['finalized', false]]))
  requireFact(
    finalized.number > incident.claimedClosing &&
      finalized.at > incident.end &&
      finalized.hash !== finalized.parent &&
      !/^0x0+$/.test(finalized.hash),
    'CASH_FINALITY',
  )
  heads.finalized = finalized
  async function block(height: number) {
    const row = header(await read(['eth_getBlockByNumber', [hex(height), false]]))
    requireFact(
      row.number === height && row.hash !== row.parent && !/^0x0+$/.test(row.hash),
      'CASH_BLOCK',
    )
    return row
  }
  async function boundary(edge: Boundary, at: number, height: number) {
    const before = await block(height)
    edge.before = before
    const after = await block(height + 1)
    edge.after = after
    requireFact(before.at <= at && after.at > at && after.parent === before.hash, 'CASH_BOUNDARY')
    requireFact(
      finalized.number === after.number
        ? canonical(after) === canonical(finalized)
        : finalized.number > after.number &&
            finalized.at > after.at &&
            (finalized.number !== after.number + 1 || finalized.parent === after.hash),
      'CASH_FINALITY',
    )
    edge.boundaryChecked = true
    return { before, after }
  }
  async function snapshot(edge: Boundary, { before, after }: Awaited<ReturnType<typeof boundary>>) {
    const height = before.number
    const tag = hex(height)
    const code = await read(['eth_getCode', [cash, tag]])
    requireFact(
      typeof code === 'string' && /^0x(?:[0-9a-f]{2})+$/.test(code) && !/^0x0+$/.test(code),
      'CASH_CODE',
    )
    const token = async (data: string) => parseUint(await read(['eth_call', [{ to: cash, data }, tag]]))
    requireFact((await token('0x313ce567')) === '6', 'CASH_DECIMALS')
    const balance = await token(selector)
    // Numeric block tags can change forks during the calls. Read both
    // headers again. This is a consistency check, not a storage proof.
    edge.rechecked =
      canonical(await block(height)) === canonical(before) &&
      canonical(await block(height + 1)) === canonical(after)
    requireFact(edge.rechecked, 'CASH_REORG')
    return { before, after, code: digest(Buffer.from(code.slice(2), 'hex')), balance }
  }
  // The old walk completed the opening state before looking at the closing
  // headers. V2 preserves both boundaries even when the first state is pruned.
  const start = await boundary(heads.opening, incident.start, incident.claimedOpening)
  const oldOpening = legacy ? await snapshot(heads.opening, start) : null
  const end = await boundary(heads.closing, incident.end, incident.claimedClosing)
  const ordered = start.after.at < end.before.at && start.before.hash !== end.before.hash
  if (!legacy) requireFact(ordered, 'CASH_BOUNDARY')
  heads.rangeChecked = ordered
  const opening = oldOpening ?? (await snapshot(heads.opening, start))
  const closing = await snapshot(heads.closing, end)
  if (legacy) requireFact(ordered, 'CASH_BOUNDARY')
  return { opening, closing, finalized }
}

// New receipts assign a distinct id to every call in a run. Even two reads
// within the same second of the very same height must have distinct evidence.
// A legacy failed network probe has only the first chain-id request (id 1).
function checkFailure(reader: Reader, host: RpcHost, rec: RecordSet, call: Call, id: number): never {
  if (!rec.failedRef) throw Error(rec.reason === 'REQUEST_BUDGET' ? 'REQUEST_BUDGET' : 'CASH_PARTIAL')
  const raw = reader.archive.get(rec.failedRef)
  const [method, params] = call
  requireFact(
    raw.upstream === host &&
      raw.source === 'B' &&
      raw.request === canonical({ jsonrpc: '2.0', method, params, id }),
    'CASH_RECEIPT',
  )
  if (raw.status === 0) {
    const code = reader.archive.body(rec.failedRef)
    requireFact(
      ['TIMEOUT', 'UNAVAILABLE', 'BODY_SIZE'].includes(code) && code === rec.reason,
      'CASH_RECEIPT',
    )
  } else if (raw.status !== 200) requireFact(rec.reason === 'HTTP_' + raw.status, 'CASH_RECEIPT')
  else
    requireFact(
      !!rec.reason &&
        !rec.reason.startsWith('HTTP_') &&
        !['REQUEST_BUDGET', 'UNAVAILABLE', 'TIMEOUT'].includes(rec.reason),
      'CASH_RECEIPT',
    )
  // Response content type and transport state cannot be reconstructed from
  // bytes. A failure is never promoted, even if its body looks parseable.
  throw Error(rec.reason!)
}

async function visit(
  reader: Reader,
  host: RpcHost,
  rec: RecordSet,
  replay: boolean,
  heads: HeadersRead,
  legacy: boolean,
) {
  let index = 0,
    first = 0,
    last = 0
  const result = await endpoint(
    async (call) => {
      const id = rec.series * 16 + index + 1
      if (replay && index >= rec.refs.length) checkFailure(reader, host, rec, call, id)
      const r = await reader.rpc(host, call, 'B', replay ? rec.refs[index] : undefined, id)
      if (!replay) rec.refs.push(r.ref)
      const raw = reader.archive.get(r.ref)
      const envelope = object(JSON.parse(reader.archive.body(r.ref)))
      requireFact(envelope.id === id && !Object.hasOwn(envelope, 'error'), 'CASH_PROTOCOL')
      first ||= raw.captured
      requireFact(
        raw.captured >= last &&
          raw.captured - first <= 1200 &&
          raw.captured >= incident.end &&
          raw.captured <= seconds(),
        'CASH_TIME',
      )
      last = raw.captured
      if (index === 1) requireFact(header(r.value).at <= last + 30, 'CASH_FINALITY')
      index++
      return r.value
    },
    heads,
    legacy,
  )
  requireFact(index === rec.refs.length && rec.reason === null && rec.failedRef === null, 'CASH_RECEIPT')
  return result
}

function parseSet(input: unknown): RecordSet {
  const { refs, failedRef, reason, series = 0, retryAfter = 0 } = object(input)
  const ref = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
  requireFact(
    Array.isArray(refs) &&
      refs.length <= 16 &&
      refs.every(ref) &&
      (failedRef === null || ref(failedRef)) &&
      (reason === null || (typeof reason === 'string' && diagnostic(new Error(reason)) === reason)) &&
      typeof series === 'number' &&
      Number.isSafeInteger(series) &&
      series >= 0 &&
      series < 2 ** 40 &&
      typeof retryAfter === 'number' &&
      Number.isSafeInteger(retryAfter) &&
      retryAfter >= 0 &&
      retryAfter <= 2147483647 &&
      (!retryAfter || (failedRef !== null && reason?.startsWith('HTTP_'))) &&
      (series > 0 || (!refs.length && failedRef !== null && reason === 'UNAVAILABLE')),
    'CASH_RECEIPT',
  )
  return { refs, failedRef, reason, series, retryAfter }
}

function chronological(db: Archive, sets: RecordSet[], at: number) {
  let previous = incident.end as number
  for (const rec of sets) {
    requireFact(rec.series === sets[0].series, 'CASH_RECEIPT')
    for (const ref of rec.failedRef ? [...rec.refs, rec.failedRef] : rec.refs) {
      const time = db.get(ref).captured
      requireFact(time >= previous && time <= at && at - time <= 2400, 'CASH_TIME')
      previous = time
    }
  }
}

export async function compareIncidentCash(
  db: Archive,
  action: { fetchPerHost: number } | { replay: string },
  options: Omit<Options, 'budget'> = {},
) {
  const replay = 'replay' in action
  const budget = replay ? 0 : integer(action.fetchPerHost, 1)
  requireFact(budget <= 48, 'CASH_BUDGET')
  const sets: RecordSet[] = []
  let legacy = false
  if (replay) {
    const raw = db.get(action.replay)
    legacy = raw.request === request('v1')
    requireFact(
      raw.source === 'review' &&
        raw.upstream === 'offline' &&
        (legacy || raw.request === request('v2')) &&
        raw.status === 200 &&
        raw.captured >= incident.end &&
        raw.captured <= seconds(),
      'CASH_SCOPE',
    )
    const saved = manifestJson(db.body(action.replay))
    requireFact(Array.isArray(saved) && saved.length === hosts.length, 'CASH_RECEIPT')
    sets.push(...saved.map(parseSet))
    chronological(db, sets, raw.captured)
  }
  const series = replay ? sets[0].series : randomInt(1, 2 ** 40)
  const results: Awaited<ReturnType<typeof endpoint>>[] = []
  const nodes = []
  for (const [i, host] of hosts.entries()) {
    const rec: RecordSet = sets[i] ?? { refs: [], failedRef: null, reason: null, series, retryAfter: 0 }
    if (!replay) sets.push(rec)
    const reader = new Reader(db, { ...options, budget })
    const headers = emptyHeaders()
    let reason: string | null = null
    try {
      results.push(await visit(reader, host, rec, replay, headers, legacy))
    } catch (e) {
      reason = diagnostic(e)
      if (!replay) {
        rec.reason = reason
        rec.failedRef = e instanceof SourceFailure ? (e.ref ?? null) : null
        if (rec.failedRef && e instanceof SourceFailure) rec.retryAfter = e.retryAfter
      }
    }
    const retryAfter = reason === rec.reason ? rec.retryAfter : 0
    // Captured times are floored. Leave a full final second for this node.
    const retryAt = retryAfter && rec.failedRef ? db.get(rec.failedRef).captured + retryAfter + 1 : null
    nodes.push({
      host,
      headers,
      requests: budget - reader.remaining,
      responses: rec.refs.length,
      reason,
      retryAfter,
      retryAt,
    })
  }
  const at = seconds()
  if (!replay) chronological(db, sets, at)
  const receipt = replay
    ? action.replay
    : db.put({
        source: 'review',
        upstream: 'offline',
        request: request('v2'),
        captured: at,
        status: 200,
        bytes: Buffer.from(canonical(sets)),
      })
  const base = { ...scope, nodes, receipt, receiptVersion: legacy ? 'v1' : 'v2' }
  if (results.length !== 2) return { ...base, status: 'INCOMPLETE', observation: null }
  const [low, high] = results.map((x) => x.finalized).sort((a, b) => a.number - b.number)
  const coherent =
    low.number === high.number
      ? canonical(low) === canonical(high)
      : low.at < high.at &&
        low.hash !== high.hash &&
        (high.number !== low.number + 1 || high.parent === low.hash)
  if (
    !coherent ||
    canonical(results[0].opening) !== canonical(results[1].opening) ||
    canonical(results[0].closing) !== canonical(results[1].closing)
  )
    return { ...base, status: 'DISAGREEMENT', observation: null }
  const { opening, closing } = results[0]
  const first = BigInt(opening.balance),
    last = BigInt(closing.balance)
  const observation = {
    opening: fixed(first),
    closing: fixed(last),
    cashChange: fixed(last - first),
    openingBlock: opening.before.number,
    closingBlock: closing.before.number,
    sameRuntime: opening.code === closing.code,
    matchesReportedBalances: first === 11072327360n && last === 40994501843n,
  }
  return {
    ...base,
    status: observation.sameRuntime ? 'OBSERVATIONS_AGREE' : 'CONTRACT_REVIEW',
    observation,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  try {
    const [mode, value] = process.argv.slice(2)
    requireFact(
      process.argv.length === 4 &&
        ((mode === 'fetch' && /^[1-9]\d?$/.test(value) && Number(value) <= 48) ||
          (mode === 'replay' && /^[0-9a-f]{64}$/.test(value))),
      'CASH_USAGE',
    )
    const db = captureDatabase(mode === 'fetch', 'polygon')
    try {
      const result = await compareIncidentCash(
        db,
        mode === 'fetch' ? { fetchPerHost: Number(value) } : { replay: value },
      )
      console.log(JSON.stringify(result))
      if (result.status !== 'OBSERVATIONS_AGREE') process.exitCode = 2
    } finally {
      db.close()
    }
  } catch (e) {
    console.error(
      JSON.stringify({ ...scope, status: 'BLOCKED', reason: diagnostic(e), ...cooldownReport(e) }),
    )
    process.exitCode = 2
  }
}
