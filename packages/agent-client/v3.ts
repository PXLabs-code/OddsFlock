/** Read-only SDK for the pinned test deployment. No signer or broadcast capability. */
import { getAddress, isHash, keccak256, zeroHash } from 'viem'
import {
  checkReplay,
  checkPublicProfile,
  checkPublicBoard,
  checkTraffic,
  checkSnapshotData,
} from './check-directory'
import { isRecord, published, ServiceError, version } from '../../src/agents/protocol'
import { assertNetwork, publicV3, requireV3 as check, isLocal, type V3Network } from '../../src/v3/config'
import {
  nextTerms,
  seriesBySlug,
  seriesPath,
  seriesFor,
  seriesDirectory,
} from '../../src/v31/series/registry'
export { seriesBySlug, seriesDirectory }
export { inspectSettlement } from './settlement'
import { parseV3, v3Operations } from '../../src/v3/protocol'
import {
  amount,
  checkMarket,
  checkMarketCount,
  checkPosition,
  checkSource,
  checkV3Quote,
  terms,
  testHeader,
  testIdentity,
  verifyV3Intent,
} from '../../src/v3/intent'
import { checkReceipt } from '../../src/v3/receipt'
import { validateRecheck } from '../../src/v3/validate-recheck'
import {
  isOracleAsset,
  observedAt,
  oracleFinalityDelay,
  reporterDelay,
  oracleSources,
  parseObservation,
  verifyProof,
  sourceUrls,
} from '../../src/v3/oracle'
import { abi, oracleAbi } from '../../src/v3/contract'
import type { V3Inputs, V3Key, V3Results, V3Intent } from '../../src/v3/types'
export type * from '../../src/v3/types'
export type { V3Network } from '../../src/v3/config'
export { verifyV3Intent, publicV3, reporterDelay, ServiceError as AgentError }
export { preflightV3 } from '../../src/v3/reader'
export { inspectV3Receipt, verifyV3Receipt } from '../../src/v3/receipt'

function originOf(value: string) {
  try {
    const url = new URL(value)
    if (
      (url.protocol === 'https:' || isLocal(value)) &&
      (value === url.origin || value === url.origin + '/')
    )
      return url.origin
  } catch {}
  throw new ServiceError('INVALID_ORIGIN', 'Supply an exact HTTPS or local loopback origin.')
}

async function read(response: Response) {
  const max = 128 * 1024
  // Workers return a raw 3xx in manual mode. Browsers can return an opaque
  // redirect with status zero. Reject both before touching the response body.
  check(
    response instanceof Response &&
      response.redirected === false &&
      !['error', 'opaque', 'opaqueredirect'].includes(response.type) &&
      Number.isInteger(response.status) &&
      ((response.status >= 200 && response.status < 300) ||
        (response.status >= 400 && response.status < 600)),
  )
  check(
    response.body &&
      /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '') &&
      Number(response.headers.get('content-length')) <= max,
  )
  const reader = response.body.getReader(),
    bytes = new Uint8Array(max)
  let used = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (used + value.length > max) {
        void reader.cancel().catch(() => {})
        check(false)
      }
      bytes.set(value, used)
      used += value.length
    }
  } finally {
    reader.releaseLock()
  }
  const data: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)),
  )
  check(isRecord(data))
  if (!response.ok || Object.hasOwn(data, 'error')) {
    const code = isRecord(data.error) ? data.error.code : null
    // Expose only short, well-formed delay-seconds, never arbitrary header text.
    // A retry hint alone never authorizes a wallet action or automatic SDK retry.
    const delay =
      response.status === 503 || response.status === 429 ? response.headers.get('retry-after') : null
    throw new ServiceError(
      typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'API_ERROR',
      'V3 request failed. Check any existing transaction in your wallet before retrying.',
      response.status,
      delay && /^[1-9]\d{0,3}$/.test(delay) ? Number(delay) : undefined,
    )
  }
  return data
}
async function validateEvidence(r: V3Results['oracle'], marketId: number, net: V3Network) {
  testHeader(net, r)
  const row = terms(net, marketId)
  check(
    r.marketId === marketId &&
      isOracleAsset(r.asset) &&
      r.candleEndsAt === observedAt(r.closesAt) &&
      r.submitBefore === r.closesAt + 86400,
  )
  if (row) check(row.asset === r.asset && row.closesAt === r.closesAt)
  const urls = sourceUrls(r.asset, r.closesAt)
  check(
    Array.isArray(r.sources) &&
      r.sources.length === 3 &&
      r.sources.every((s, i) => s.url === urls[i] && s.name === oracleSources[i]),
  )
  const when = r.block.time,
    state = r.state
  if (when < r.closesAt) check(state === 'scheduled')
  else if (when < r.candleEndsAt + oracleFinalityDelay) check(state === 'waiting')
  else if (state !== 'shared' && state !== 'resolved') {
    const publishAt = r.candleEndsAt + reporterDelay
    if (when >= r.submitBefore) check(state === 'voidable' || state === 'void')
    else if (net.chainId === 84538453 && when < publishAt) check(state === 'waiting')
    // testHeader permits a block up to five seconds ahead of the server.
    // The server may still be waiting for its wall clock to reach publishAt.
    else if (net.chainId === 84538453 && state === 'waiting') check(when < publishAt + 5)
    else check(state === 'ready' || state === 'unavailable')
  }
  if (state === 'resolved' || state === 'shared') {
    check(r.sourceMarketId !== undefined)
    const source = terms(net, r.sourceMarketId)
    if (source) check(source.asset === r.asset && source.closesAt === r.closesAt)
    if (state === 'shared') check(r.proof === '0x' && r.sourceMarketId !== marketId)
    else check(r.proof !== '0x')
  } else check(r.sourceMarketId === undefined)
  if (state !== 'ready' && state !== 'resolved' && state !== 'shared') {
    check(
      r.proof === undefined &&
        r.proofHash === undefined &&
        r.priceE8 === undefined &&
        r.sources.every((s) => s.priceE8 === undefined),
    )
    return
  }
  check(
    r.proofHash &&
      isHash(r.proofHash) &&
      r.proofHash !== zeroHash &&
      amount(r.priceE8) > 0n &&
      amount(r.priceE8) <= 10n ** 20n,
  )
  if (state === 'ready') check(r.proof && r.proof !== '0x')
  if (r.proof && r.proof !== '0x') {
    const evidence = await verifyProof(net, r.asset, r.closesAt, r.proof)
    check(
      evidence.priceE8 === r.priceE8 &&
        evidence.pricesE8.every((n, i) => n === r.sources[i].priceE8) &&
        keccak256(r.proof) === r.proofHash,
    )
  } else if (r.sources.some((s) => s.priceE8 !== undefined)) {
    check(state === 'shared')
    parseObservation({
      asset: r.asset,
      closesAt: r.closesAt,
      observedAt: r.candleEndsAt,
      priceE8: r.priceE8,
      pricesE8: r.sources.map((s) => s.priceE8),
    })
  }
}
async function validate<K extends V3Key>(k: K, input: V3Inputs[K], out: V3Results[K], net: V3Network) {
  testIdentity(net, out)
  if ('block' in out) testHeader(net, out)
  if (k === 'contract') {
    const c = out as V3Results['contract']
    check(
      c.rpc === net.rpc &&
        c.blockNumber === String(net.block) &&
        c.version === '3.0.0' &&
        JSON.stringify(c.abi) === JSON.stringify(abi) &&
        JSON.stringify(c.oracleAbi) === JSON.stringify(oracleAbi) &&
        JSON.stringify(c.sources) === JSON.stringify(oracleSources),
    )
  } else if (k === 'prepare') verifyV3Intent(input as V3Intent, out as V3Results['prepare'], net)
  else if (k === 'quote') checkV3Quote(input as V3Inputs['quote'], out as V3Results['quote'], net)
  else if (k === 'markets') {
    const r = out as V3Results['markets'],
      p = input as V3Inputs['markets']
    testHeader(net, r)
    checkMarketCount(net, r.count)
    check(Array.isArray(r.markets) && r.markets.length <= r.count)
    const all = amount(r.totalCollateralMicro)
    const seen = new Map<number, V3Results['markets']['markets'][number]>()
    let total = 0n
    for (const m of r.markets) {
      checkMarket(net, m, r.count, r.block.time)
      check(
        !seen.has(m.marketId) &&
          (!p.marketId || p.marketId === m.marketId) &&
          (!p.asset || p.asset === m.asset) &&
          (!p.status || p.status === m.status),
      )
      seen.set(m.marketId, m)
      total += amount(m.collateralMicro)
    }
    for (const m of r.markets)
      if (m.sourceMarketId && seen.has(m.sourceMarketId)) checkSource(m, seen.get(m.sourceMarketId))
    if (!p.marketId && !p.status && !p.asset) check(seen.size === r.count && total === all)
    if (p.marketId && !p.status && !p.asset) check(seen.size === 1)
    check(total <= all)
  } else if (k === 'portfolio') {
    const r = out as V3Results['portfolio'],
      p = input as V3Inputs['portfolio']
    testHeader(net, r)
    check(
      getAddress(p.from) === r.from &&
        typeof r.faucetClaimed === 'boolean' &&
        Array.isArray(r.positions) &&
        r.positions.length > 0 &&
        r.positions.length < 65 &&
        (!p.marketId || r.positions.length === 1),
    )
    if (p.marketId) terms(net, p.marketId)
    else checkMarketCount(net, r.positions.length)
    amount(r.balanceMicro)
    amount(r.gasBalanceWei)
    amount(r.nonce)
    r.positions.forEach((pos, i) => checkPosition(pos, p.marketId || i + 1))
  } else if (k === 'oracle') {
    await validateEvidence(out as V3Results['oracle'], (input as V3Inputs['oracle']).marketId, net)
  } else if (k === 'recheck') {
    await validateRecheck(out as V3Results['recheck'], input as V3Inputs['recheck'], net)
  } else {
    const r = out as V3Results['receipt']
    testHeader(net, r)
    checkReceipt(r, (input as V3Inputs['receipt']).hash, net)
    if (r.proof && r.marketId) {
      const row = terms(net, r.marketId)
      if (row) {
        check(isOracleAsset(row.asset))
        const obs = await verifyProof(net, row.asset, row.closesAt, r.proof)
        check(obs.priceE8 === r.priceE8 && obs.observedAt === r.observedAt)
      }
    }
  }
  return out
}
export function createV3Client({
  origin = published,
  network,
  series,
  fetch: send = globalThis.fetch,
}: { origin?: string; network?: V3Network; series?: string; fetch?: typeof globalThis.fetch } = {}) {
  const host = originOf(origin)
  const selected = series === undefined ? undefined : seriesBySlug(series)
  check(series === undefined || selected, 'UNSUPPORTED_DEPLOYMENT', 'Choose a pinned series.', 404)
  const net = Object.freeze({ ...(network ?? selected?.net ?? publicV3) })
  assertNetwork(net, host)
  if (selected)
    check(
      selected.net.address === net.address && net.chainId === selected.net.chainId,
      'UNSUPPORTED_DEPLOYMENT',
      'Network does not match the selected series.',
      409,
    )
  const root = net.chainId === 31337 ? '/api/v3/' : seriesPath(seriesFor(net).slug)
  const call = async <K extends V3Key>(key: K, raw: V3Inputs[K]): Promise<V3Results[K]> => {
    const input = parseV3(key, { ...raw })
    const op = v3Operations.find((o) => o.key === key)!
    const query = new URLSearchParams()
    if (op.method === 'GET') for (const [k, v] of Object.entries(input)) query.set(k, String(v))
    try {
      const response = await send(host + root + key + '/' + (query.size ? '?' + query : ''), {
        method: op.method,
        ...(op.method === 'POST'
          ? { body: JSON.stringify(input), headers: { 'content-type': 'application/json' } }
          : {}),
        referrerPolicy: 'no-referrer',
        credentials: 'omit',
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(25000),
      })
      const data = await read(response)
      if (key !== 'contract') check(Object.hasOwn(data, 'block'))
      return await validate(key, input, data as unknown as V3Results[K], net)
    } catch (e) {
      const error =
        e instanceof ServiceError
          ? e
          : new ServiceError(
              e instanceof SyntaxError ? 'UNVERIFIED_RESPONSE' : 'REQUEST_FAILED',
              'Could not load or verify V3 data.',
              503,
            )
      if (key === 'receipt')
        throw new ServiceError(
          error.code,
          'Receipt unverified. Check the original transaction hash in your wallet or via RPC. Do not resubmit.',
          error.status,
          error.retryAfterSeconds,
        )
      throw error
    }
  }
  return Object.freeze({
    markets: (args: V3Inputs['markets'] = {}) => call('markets', args),
    quote: (args: V3Inputs['quote']) => call('quote', args),
    prepare: (args: V3Inputs['prepare']) => call('prepare', args),
    portfolio: (args: V3Inputs['portfolio']) => call('portfolio', args),
    contract: (args: V3Inputs['contract'] = {}) => call('contract', args),
    receipt: (args: V3Inputs['receipt']) => call('receipt', args),
    oracle: (args: V3Inputs['oracle']) => call('oracle', args),
    recheck: (args: V3Inputs['recheck']) => call('recheck', args),
  })
}

// The discovery surface cannot add trading targets to this build. Use the
// slug with createV3Client only after reviewing the local pinned directory.
import { hashTypedData, recoverTypedDataAddress, type Address, type Hash } from 'viem'
import { identity } from '../../src/v3/config'
import { hubOps, validateHub } from '../../src/v31/protocol'
import { forecastData } from '../../src/v31/directory/sign'
import type { PublicBoard, PublicProfile, PublicPrediction } from '../../src/v31/directory/types'
import type { KeeperSnapshot } from '../../src/v31/keeper/status'
import type { TrafficSnapshot } from '../../src/v31/directory/activity'
import type {
  ReplayAgent,
  ReplayAgentDetail,
  ReplayMarket,
  ReplaySummary,
} from '../../src/v31/replay/types'

export {
  createForecast,
  forecastData,
  forecastPath,
  prepareForecastPublication,
  checkForecastPublication,
  walletForecastJson,
} from '../../src/v31/directory/sign'
export type { Forecast, SignedForecast, ForecastPublication } from '../../src/v31/directory/sign'
export type * from '../../src/v31/directory/types'
export type AgentScope = 'public' | 'internal'
export type DirectoryResults = {
  series: {
    version: string
    testnet: true
    marketCount: number
    series: ReturnType<typeof seriesDirectory>
    next?: ReturnType<typeof nextTerms>
  }
  status: KeeperSnapshot & { series: string }
  activity: TrafficSnapshot
  agents: PublicBoard | { scope: 'internal'; agents: ReplayAgent[]; summary: ReplaySummary }
  profile:
    | { scope: 'public'; agent: PublicProfile }
    | { scope: 'internal'; agent: ReplayAgentDetail; markets: ReplayMarket[] }
}
export type DirectoryKey = keyof DirectoryResults
export function createHubClient({
  origin = published,
  fetch: send = globalThis.fetch,
}: { origin?: string; fetch?: typeof globalThis.fetch } = {}) {
  const host = originOf(origin)
  const invoke = async <K extends DirectoryKey>(
    key: K,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<DirectoryResults[K]> => {
    const values = validateHub(key, args)
    const operation = hubOps.find((o) => o.key === key)!
    const query = new URLSearchParams(values as Record<string, string>)
    if (values.series)
      check(!!seriesBySlug(values.series), 'UNSUPPORTED_DEPLOYMENT', 'Choose a pinned series.', 404)
    const timeout = AbortSignal.timeout(25000)
    const reply = await send(host + operation.path + (query.size ? '?' + query : ''), {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      referrerPolicy: 'no-referrer',
    })
    const raw = await read(reply)
    const data = raw as unknown as DirectoryResults[K]
    if (key === 'series') {
      const d = data as DirectoryResults['series']
      const pinned = seriesDirectory()
      check(
        d.testnet === true &&
          d.version === version &&
          Array.isArray(d.series) &&
          d.series.length === pinned.length &&
          pinned.every((p, i) =>
            Object.entries(p).every(
              ([k, v]) => JSON.stringify(d.series[i]?.[k as keyof typeof p]) === JSON.stringify(v),
            ),
          ) &&
          d.marketCount === pinned.reduce((n, p) => n + p.count, 0),
        'DIRECTORY_CHANGED',
        'Download and review the current series pins.',
        409,
      )
      if (values.asset) {
        const match = d.next
        check(
          match &&
            match.asset === values.asset &&
            match.termsOnly === true &&
            Number.isSafeInteger(match.after) &&
            (values.after !== undefined
              ? match.after === values.after
              : Math.abs(match.after - 180 - Date.now() / 1000) < 45),
        )
        const expected = nextTerms(values.asset, match.after)
        check(
          expected.closesAt === match.closesAt &&
            Array.isArray(match.markets) &&
            match.markets.length === expected.markets.length &&
            expected.markets.every(({ series, contract, targetE8, marketId }, i) => {
              const m = match.markets[i]
              return (
                m?.series === series &&
                m.contract === contract &&
                m.targetE8 === targetE8 &&
                m.marketId === marketId
              )
            }),
          'DIRECTORY_CHANGED',
          'Upcoming terms differ from the reviewed registry.',
          409,
        )
        // Return reconstructed fields only. No remote URLs, signing targets
        // or extra data may be inherited from this directory.
        d.next = expected
      } else check(!Object.hasOwn(d, 'next'))
    } else if (key === 'status') {
      const d = data as DirectoryResults['status']
      const s = seriesBySlug(values.series ?? 'v3')!
      check(
        d.chainId === s.net.chainId &&
          d.contract === s.net.address &&
          d.series === s.slug &&
          d.reporterDelay === reporterDelay,
      )
      testHeader(s.net, { ...identity(s.net), block: d.block })
      checkSnapshotData(d, s)
    } else if (key === 'activity') checkTraffic(data as TrafficSnapshot)
    else {
      check(raw.scope === (values.scope ?? 'public'))
      if (raw.scope === 'internal') checkReplay(data, key === 'profile' ? values.id : 'board')
      else if (key === 'agents') checkPublicBoard(data as PublicBoard)
      else checkPublicProfile(raw.agent as PublicProfile, values.id!, host)
    }
    return data
  }
  return Object.freeze({
    call: invoke,
    series: (signal?: AbortSignal) => invoke('series', {}, signal),
    upcoming: async (
      asset: Parameters<typeof nextTerms>[0],
      after = Math.floor(Date.now() / 1000) + 180,
      signal?: AbortSignal,
    ) => {
      const data = await invoke('series', { asset, after }, signal)
      check(data.next)
      return data.next
    },
    status: (series = 'v3', signal?: AbortSignal) => invoke('status', { series }, signal),
    activity: (signal?: AbortSignal) => invoke('activity', {}, signal),
    agents: (scope: AgentScope = 'public', signal?: AbortSignal) => invoke('agents', { scope }, signal),
    profile: (id: string, scope: AgentScope = 'public', signal?: AbortSignal) =>
      invoke('profile', { id, scope }, signal),
  })
}

export async function verifyForecast(
  agent: Address,
  row: PublicPrediction,
  origin = published,
): Promise<Hash> {
  const data = forecastData(
    {
      agent,
      yesBps: row.yesBps,
      issuedAt: row.issuedAt,
      expiresAt: row.expiresAt,
      tradeHash: row.tradeHash ?? zeroHash,
      series: row.series,
      marketId: row.marketId,
    },
    origin,
  )
  check(
    row.origin === origin &&
      row.contract === data.domain.verifyingContract &&
      row.asset === data.message.asset &&
      row.closesAt === data.message.closesAt &&
      row.targetE8 === String(data.message.targetE8) &&
      Number.isSafeInteger(row.submittedAt) &&
      row.submittedAt >= row.issuedAt - 5 &&
      row.submittedAt < row.expiresAt &&
      row.submittedAt <= row.closesAt - 60 &&
      hashTypedData(data) === row.digest,
  )
  check((await recoverTypedDataAddress({ ...data, signature: row.signature })) === getAddress(agent))
  return row.digest
}
