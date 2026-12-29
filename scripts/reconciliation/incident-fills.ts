// Three fixed public observations only. Never writes the canonical block
// index, the wallet ledger, an approval or a publication.
import { randomInt } from 'node:crypto'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { canonical, integer, requireFact } from '@/features/reconciliation/amount'
import { hexInt } from '@/features/reconciliation/polygon'
import { type Archive, seconds } from './archive'
import { captureDatabase, cooldownReport } from './capture'
import { checkedHead, fixedFills, inspectFill, receiptHeight, sourceDigest } from './incident-fill-events'
import { field, manifestJson } from './pages'
import { Reader, SourceFailure, type Call, type Options, type RpcHost } from './public-read'
import { incident } from './xtx'

const hosts: RpcHost[] = ['polygon-bor-rpc.publicnode.com', 'polygon.drpc.org']
const request = canonical({ kind: 'incident-fills/v1', hosts, sourceDigest, incident })
const scope = {
  scope: 'THREE_PUBLIC_RECEIPTS_ONLY',
  sourceDigest,
  decision: 'D',
  eligible: false,
  profit: null,
  contractReviewed: false,
  completePortfolio: false,
  walletLogin: 'BLOCKED',
}
type Read = Extract<
  Call,
  ['eth_chainId' | 'eth_getTransactionReceipt' | 'eth_getBlockByNumber', unknown[]]
>
type Attempt = { ref: string; retryAfter: number; rejectedType: boolean }
type Trace = { nonce: number; budget: number; attempts: Attempt[][] }
type OptionsWithoutBudget = Omit<Options, 'budget'>
type Head = ReturnType<typeof checkedHead>
type Observation = ReturnType<typeof inspectFill>
type Detail = { row: number; reason: string | null; observation: Observation | null }
const transient = new Set([
  'TIMEOUT',
  'UNAVAILABLE',
  'HTTP_408',
  'HTTP_500',
  'HTTP_502',
  'HTTP_503',
  'HTTP_504',
])
const known = new Set([
  ...transient,
  'REQUEST_BUDGET',
  'BODY_SIZE',
  'RESPONSE_TYPE',
  'INVALID_UTF8',
  'RPC_PROTOCOL',
  'INVALID_JSON',
  'DUPLICATE_JSON_KEY',
  'RPC_RANGE',
  'RPC_ERROR',
  'MISSING_HISTORY',
  'FILL_NETWORK',
  'FILL_FINALITY',
  'FILL_HEADER',
  'FILL_RECEIPT',
  'FILL_STATUS',
  'FILL_WINDOW',
  'FILL_BLOCK',
  'FILL_LOG',
  'FILL_CONFLICT',
  'FILL_SOURCE',
  'FILL_TRACE',
  'FILL_USAGE',
])
function reason(e: unknown) {
  const s = e instanceof Error ? e.message : ''
  return known.has(s) || /^HTTP_[1-5]\d\d$/.test(s) ? s : 'INVALID_EVIDENCE'
}
function validate<T>(fn: () => T) {
  try {
    return fn()
  } catch (error) {
    throw new SourceFailure(reason(error))
  }
}
function coherent(a: Head, b: Head): boolean {
  if (a.number === b.number) return canonical(a) === canonical(b)
  if (a.number > b.number) return coherent(b, a)
  return a.hash !== b.hash && a.at < b.at && (b.number !== a.number + 1 || b.parent === a.hash)
}

// One Reader slot per attempt so a 429 always stops that host immediately.
// Record each intermediate failure too. Replay has no network budget and
// validates the exact request, not just a reference to a body.
async function observe(
  db: Archive,
  trace: Trace,
  node: number,
  replay: boolean,
  options: OptionsWithoutBudget,
  time: { last: number; until: number },
  fills: ReturnType<typeof fixedFills>,
) {
  const host = hosts[node],
    attempts = trace.attempts[node]
  let count = 0,
    retryAfter = 0,
    retryAt: number | null = null
  const pause = options.wait ?? wait
  async function read(call: Read): Promise<unknown> {
    for (let n = 0; ; n++) {
      if (count === trace.budget) throw new SourceFailure('REQUEST_BUDGET')
      if (!replay && count) await pause(n ? 500 * 2 ** n : (options.minDelayMs ?? 500))
      const receiver = new Reader(db, { ...options, budget: replay ? 0 : 1 })
      const id = trace.nonce * 64 + node * 32 + ++count
      const saved = replay ? attempts[count - 1] : undefined
      let ref: string, value: unknown, failure: SourceFailure | undefined
      try {
        if (replay) {
          requireFact(
            saved && typeof saved.rejectedType === 'boolean' && integer(saved.retryAfter) <= 2147483647,
            'FILL_TRACE',
          )
          const raw = db.get(saved.ref)
          const [method, params] = call
          requireFact(
            raw.source === 'B' &&
              raw.upstream === host &&
              raw.request === canonical({ jsonrpc: '2.0', id, method, params }),
            'FILL_TRACE',
          )
          if (raw.status === 0) {
            const code = db.body(saved.ref)
            requireFact(['BODY_SIZE', 'TIMEOUT', 'UNAVAILABLE'].includes(code), 'FILL_TRACE')
            throw new SourceFailure(code, 0, saved.ref)
          }
          if (raw.status !== 200)
            throw new SourceFailure('HTTP_' + raw.status, saved.retryAfter, saved.ref)
          // The evidence archive has raw bytes but no response headers.
          if (saved.rejectedType) throw new SourceFailure('RESPONSE_TYPE', 0, saved.ref)
        }
        const response = await receiver.rpc(host, call, 'B', saved?.ref, id)
        ref = response.ref
        value = response.value
      } catch (error) {
        if (!(error instanceof SourceFailure) || !error.ref) throw error
        ref = error.ref
        failure = error
      }
      const item = {
        ref,
        retryAfter: failure?.retryAfter ?? 0,
        rejectedType: failure?.message === 'RESPONSE_TYPE',
      }
      if (replay) requireFact(canonical(saved) === canonical(item), 'FILL_TRACE')
      else attempts.push(item)
      const at = db.get(ref).captured
      requireFact(at >= time.last && at <= (replay ? time.until : seconds()), 'FILL_TRACE')
      time.last = at
      if (!failure) return value
      if (failure.retryAfter > 0) {
        retryAfter = failure.retryAfter
        retryAt = at + retryAfter + 1
      }
      if (retryAfter || n >= 2 || count >= trace.budget || !transient.has(failure.message)) throw failure
    }
  }

  let chainConfirmed = false,
    final: Head | null = null,
    stopped: string | null = null
  const rows: Detail[] = fills.map((f) => ({ row: f.row, reason: 'NOT_ATTEMPTED', observation: null }))
  try {
    const chain = await read(['eth_chainId', []])
    validate(() => requireFact(hexInt(field(chain)) === incident.chainId, 'FILL_NETWORK'))
    chainConfirmed = true
    const confirmed = await read(['eth_getBlockByNumber', ['finalized', false]])
    const head = validate(() => {
      const h = checkedHead(confirmed)
      requireFact(h.at > incident.end && h.at <= time.last + 30, 'FILL_FINALITY')
      return h
    })
    final = head
    for (const [i, fill] of fills.entries()) {
      try {
        const raw = await read(['eth_getTransactionReceipt', [fill.tx]])
        const height = validate(() => receiptHeight(raw, fill, head))
        const block = await read(['eth_getBlockByNumber', ['0x' + height.toString(16), false]])
        const observation = validate(() => inspectFill(raw, block, fill, head))
        validate(() =>
          requireFact(
            rows.every(
              (r) =>
                !r.observation ||
                (coherent(r.observation.block, observation.block) &&
                  (r.observation.block.number !== height ||
                    r.observation.transactionIndex !== observation.transactionIndex)),
            ),
            'FILL_CONFLICT',
          ),
        )
        rows[i] = { row: fill.row, reason: null, observation }
      } catch (e) {
        if (!(e instanceof SourceFailure)) throw e
        rows[i].reason = reason(e)
        // A missing transaction cannot invalidate a different transaction.
        // Transport, protocol and rate errors stop further calls to this host.
        if (retryAfter || !(e.message === 'MISSING_HISTORY' || e.message.startsWith('FILL_'))) throw e
      }
    }
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error
    stopped = reason(error)
  }
  requireFact(count === attempts.length, 'FILL_TRACE')
  return {
    host,
    chainConfirmed,
    final,
    requests: replay ? 0 : count,
    recordedAttempts: count,
    stopped,
    retryAfter,
    retryAt,
    rows,
  }
}

export async function compareIncidentFills(
  db: Archive,
  action: { fetchPerHost: number } | { replay: string },
  options: OptionsWithoutBudget = {},
) {
  const fills = fixedFills()
  const replay = 'replay' in action
  const time = { last: Number(incident.end), until: seconds() }
  let trace: Trace
  if (replay) {
    const raw = db.get(action.replay)
    requireFact(
      raw.source === 'review' &&
        raw.upstream === 'offline' &&
        raw.request === request &&
        raw.status === 200 &&
        raw.captured >= incident.end &&
        raw.captured <= seconds(),
      'FILL_TRACE',
    )
    time.until = raw.captured
    trace = manifestJson(db.body(action.replay)) as Trace
    requireFact(
      trace &&
        integer(trace.nonce, 1) < 2 ** 32 &&
        integer(trace.budget, 1) <= 24 &&
        Array.isArray(trace.attempts) &&
        trace.attempts.length === 2 &&
        trace.attempts.every((a) => Array.isArray(a) && a.length > 0 && a.length <= trace.budget),
      'FILL_TRACE',
    )
  } else {
    requireFact(integer(action.fetchPerHost, 1) <= 24, 'FILL_USAGE')
    trace = { nonce: randomInt(1, 2 ** 32), budget: action.fetchPerHost, attempts: [[], []] }
  }
  const nodes = []
  for (const i of [0, 1]) nodes.push(await observe(db, trace, i, replay, options, time, fills))
  const at = replay ? time.until : seconds()
  requireFact(at >= time.last && at - db.get(trace.attempts[0][0].ref).captured <= 1800, 'FILL_TRACE')
  const receipt = replay
    ? action.replay
    : db.put({
        source: 'review',
        upstream: 'offline',
        request,
        captured: at,
        status: 200,
        bytes: Buffer.from(canonical(trace)),
      })
  const [a, b] = nodes
  const headsCompatible = a.final && b.final ? coherent(a.final, b.final) : null
  const comparison = fills.map((f, i) => {
    const left = a.rows[i].observation,
      right = b.rows[i].observation
    const agreement =
      !left && !right
        ? 'MISSING'
        : !left || !right
          ? 'SINGLE_NODE'
          : !headsCompatible || canonical(left) !== canonical(right)
            ? 'DISAGREEMENT'
            : left.consistent
              ? 'AGREE'
              : 'REVIEW'
    return {
      row: f.row,
      expectedAt: f.at,
      expectedAtoms: f.size,
      reportedMicro: f.reportedMicro,
      agreement,
    }
  })
  const status =
    headsCompatible === false || comparison.some((t) => t.agreement === 'DISAGREEMENT')
      ? 'DISAGREEMENT'
      : comparison.every((t) => t.agreement === 'AGREE')
        ? 'OBSERVATIONS_AGREE'
        : comparison.some((t) => t.agreement === 'MISSING' || t.agreement === 'SINGLE_NODE')
          ? 'INCOMPLETE'
          : 'REVIEW'
  return { ...scope, status, receipt, captured: at, headsCompatible, nodes, comparison }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  try {
    const [mode, value] = process.argv.slice(2)
    requireFact(
      process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' &&
        process.argv.length === 4 &&
        ((mode === 'fetch' && /^[1-9]\d?$/.test(value) && Number(value) <= 24) ||
          (mode === 'replay' && /^[0-9a-f]{64}$/.test(value))),
      'FILL_USAGE',
    )
    const db = captureDatabase(mode === 'fetch', 'polygon')
    try {
      const result = await compareIncidentFills(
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
      JSON.stringify({ ...scope, status: 'BLOCKED', reason: reason(e), ...cooldownReport(e) }),
    )
    process.exitCode = 2
  }
}
