import { getAddress, isAddress } from 'viem/utils'
import type { AgentReader, contractInfo } from '../../src/agents/markets'
import {
  isRecord,
  kinds,
  methods,
  operations,
  parseInput,
  published,
  ServiceError,
  statuses,
  type Input,
  type Operation,
  type Prepare,
} from '../../src/agents/protocol'
import { simulate, type SimulationResult } from '../../src/agents/simulate'
import { abi } from '../../src/eth/contract'
import { vibenet } from '../../src/eth/deployment'
import { SEED, UNIT } from '../../src/eth/pricing'
import { networks } from '../../src/web3/networks'
import {
  check,
  checkQuote,
  checkStamp,
  decimal,
  exact,
  hash,
  reservePrice,
  seconds,
  verifyIntent,
} from './verify'

export { verifyIntent, ServiceError as AgentError }
export type { Input, Prepare, SimulationResult }
type Result = {
  [K in Exclude<Operation, 'contract' | 'simulate'>]: Awaited<ReturnType<AgentReader[K]>>
} & { contract: ReturnType<typeof contractInfo>; simulate: SimulationResult }
type Options = { origin?: string; fetch?: typeof globalThis.fetch }

function serviceOrigin(value: string) {
  try {
    const url = new URL(value)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (
      (url.protocol === 'https:' || (local && url.protocol === 'http:')) &&
      (value === url.origin || value === url.origin + '/')
    )
      return url.origin
  } catch {}
  throw new ServiceError('INVALID_ORIGIN', 'Use an HTTPS origin or a loopback HTTP origin.')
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
  const reader = response.body.getReader()
  const bytes = new Uint8Array(max)
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.length + size > max) {
        void reader.cancel().catch(() => {})
        check(false)
      }
      bytes.set(value, size)
      size += value.length
    }
  } finally {
    reader.releaseLock()
  }
  const result: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)),
  )
  check(isRecord(result))
  if (!response.ok || Object.hasOwn(result, 'error')) {
    const code = isRecord(result.error) ? result.error.code : null
    // Keep arbitrary upstream text, URL parameters and wallet details out of errors.
    throw new ServiceError(
      typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'API_ERROR',
      'OddsFlock request failed. Check any existing transaction in your wallet before retrying.',
      response.status,
    )
  }
  return result
}

function rows(value: unknown, marketId?: number) {
  check(Array.isArray(value) && value.length <= 3)
  const ids = new Set<number>()
  return value.map((row) => {
    check(isRecord(row))
    const id = row.marketId
    check(
      typeof id === 'number' &&
        Number.isSafeInteger(id) &&
        id > 0 &&
        id <= 2147483647 &&
        (!marketId || id === marketId) &&
        !ids.has(id),
    )
    ids.add(id)
    return row
  })
}

function checkReceipt(result: Record<string, unknown>, requested: string, time: number) {
  const { block, inclusion, status, action, from } = result
  check(
    result.hash === requested.toLowerCase() &&
      hash(result.hash) &&
      hash(result.inputHash) &&
      typeof from === 'string' &&
      isAddress(from) &&
      (status === 'failed' || status === 'confirmed') &&
      methods.some((a) => a === action) &&
      isRecord(block) &&
      isRecord(inclusion) &&
      hash(inclusion.hash),
  )
  const head = decimal(block.height),
    mined = decimal(inclusion.height)
  check(
    mined >= vibenet.block &&
      mined <= head &&
      decimal(inclusion.confirmations) === head - mined + 1n &&
      seconds(inclusion.time) <= time &&
      (mined !== head || (inclusion.hash === block.hash && inclusion.time === block.time)),
  )
  const value = decimal(result.valueWei)
  if (action === 'buy') check(value > 0n && value <= SEED)
  else check(value === (action === 'openRound' ? SEED : 0n))
  if (status === 'failed') {
    check(result.amountWei === undefined && result.outcome === undefined)
    return
  }
  check(
    typeof result.marketId === 'number' && Number.isSafeInteger(result.marketId) && result.marketId > 0,
  )
  if (action === 'buy' || action === 'sell') {
    const size = decimal(result.shares),
      amount = decimal(result.amountWei)
    decimal(result.nonce)
    check(
      size > 0n &&
        size <= 10000n &&
        amount > 0n &&
        (action === 'buy' ? amount <= value && value <= size * UNIT : amount < size * UNIT) &&
        (result.side === 'YES' || result.side === 'NO'),
    )
  } else {
    check(result.nonce === undefined && result.side === undefined && result.shares === undefined)
    if (action === 'claim') check(decimal(result.amountWei) % UNIT === 0n)
    else if (action === 'claimLiquidity') check(decimal(result.amountWei) > 0n)
    else check(result.amountWei === undefined)
  }
  if (action === 'settleRound') check(result.outcome === '1' || result.outcome === '2')
  else check(result.outcome === undefined)
}

// The three round kinds and thresholds are fixed by the pinned PredictXETH release.
const targets = [
  { target: 1_000_000_000_000_000n, unit: 'wei' },
  { target: 5n, unit: 'addresses' },
  { target: 500n, unit: 'YES shares' },
] as const

function checkMarket(market: Record<string, unknown>, time: number) {
  const { yesReserve, noReserve, yesBps } = reservePrice(market.reserves)
  const backing = decimal(market.collateralWei)
  const payout = decimal(market.liquidityPayoutWei)
  const volume = decimal(market.volumeWei)
  const closes = seconds(market.closesAt)
  const { kind, progress, status } = market
  check(kind === 1 || kind === 2 || kind === 3)
  const { target, unit } = targets[kind - 1]
  check(
    market.metric === kinds[kind - 1] &&
      isRecord(progress) &&
      progress.unit === unit &&
      decimal(progress.target) === target &&
      backing <= SEED + volume,
  )
  const current = decimal(progress.value)
  if (kind === 1) check(current === volume)
  if (status === 'open') check(closes > time)
  if (status === 'closed' || status === 'resolved') check(closes <= time)
  check(
    typeof market.provider === 'string' &&
      isAddress(market.provider) &&
      !/^0x0{40}$/i.test(market.provider) &&
      typeof market.liquidityClaimed === 'boolean' &&
      market.yesBps === yesBps &&
      market.noBps === 10000 - yesBps,
  )
  if (status === 'resolved') {
    check(
      market.result === (current >= target ? 'YES' : 'NO') &&
        payout === (market.result === 'YES' ? yesReserve : noReserve),
    )
    const remaining = backing - (market.liquidityClaimed ? 0n : payout)
    check(remaining >= 0n && remaining % UNIT === 0n)
  } else {
    check(
      market.result === null &&
        !market.liquidityClaimed &&
        payout === 0n &&
        backing >= yesReserve &&
        backing >= noReserve &&
        (volume + SEED - backing) % 2n === 0n &&
        (backing - yesReserve) % UNIT === 0n,
    )
    if (kind === 3) check(current * UNIT === backing - yesReserve)
  }
}

/** REST reads and unsigned preparation only. Never accepts a wallet, key or signing callback. */
export function createAgentClient(options: Options = {}) {
  const origin = serviceOrigin(options.origin ?? published)
  const transport = options.fetch ?? globalThis.fetch
  async function call<K extends Operation>(key: K, value: Input[K]): Promise<Result[K]> {
    const input = parseInput(key, { ...value })
    if ('orders' in input) input.orders = Array.from(input.orders, (item) => ({ ...item }))
    const { method, path } = operations.find((op) => op.key === key)!
    const url = new URL(path, origin)
    const headers = new Headers({ Accept: 'application/json' })
    if (method === 'GET') {
      for (const [k, v] of Object.entries(input)) url.searchParams.set(k, String(v))
    } else headers.set('Content-Type', 'application/json')
    let result: Record<string, unknown>
    try {
      const response = await transport(url, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(input) : undefined,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'manual',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(15000),
      })
      result = await read(response)
    } catch (error) {
      if (key === 'receipt')
        throw new ServiceError(
          error instanceof ServiceError ? error.code : 'SERVICE_UNAVAILABLE',
          'Receipt unavailable. Check the original hash and wallet history. Do not resubmit.',
          error instanceof ServiceError ? error.status : 503,
        )
      if (error instanceof ServiceError) throw error
      throw new ServiceError('SERVICE_UNAVAILABLE', 'Could not read the OddsFlock response.', 503)
    }
    if (key === 'prepare') {
      result.transaction = verifyIntent(input as Prepare, result)
    } else if (key === 'simulate') {
      check(exact(result, simulate((input as Input['simulate']).orders)))
    } else if (key === 'contract') {
      checkStamp(result, false)
      check(
        result.rpc === networks[vibenet.chain].rpc &&
          result.explorer === networks[vibenet.chain].explorer &&
          exact(result.actions, methods) &&
          exact(result.abi, abi),
      )
    } else {
      const time = checkStamp(result)
      if (key === 'quote') {
        check(result.checksAccount === false)
        checkQuote(input as Input['quote'], result, time)
      } else if (key === 'markets') {
        const filter = input as Input['markets']
        for (const market of rows(result.markets, filter.marketId)) {
          checkMarket(market, time)
          check(
            typeof market.question === 'string' &&
              typeof market.rules === 'string' &&
              (!filter.status || market.status === filter.status) &&
              statuses.some((s) => s === market.status),
          )
        }
      } else if (key === 'portfolio') {
        const { from, marketId } = input as Input['portfolio']
        check(isAddress(from) && result.from === getAddress(from))
        decimal(result.balanceWei)
        decimal(result.nonce)
        for (const position of rows(result.positions, marketId)) {
          const yes = decimal(position.yesShares)
          const no = decimal(position.noShares)
          const payout = decimal(position.payoutWei)
          check(
            typeof position.claimed === 'boolean' &&
              typeof position.claimable === 'boolean' &&
              !(position.claimed && position.claimable) &&
              (!(position.claimed || position.claimable) || yes + no > 0n) &&
              (position.claimed ? payout === yes * UNIT || payout === no * UNIT : payout === 0n),
          )
        }
      } else checkReceipt(result, (input as Input['receipt']).hash, time)
    }
    return result as Result[K]
  }
  return {
    markets: (input: Input['markets'] = {}) => call('markets', input),
    quote: (input: Input['quote']) => call('quote', input),
    portfolio: (input: Input['portfolio']) => call('portfolio', input),
    prepare: (input: Prepare) => call('prepare', input),
    receipt: (input: Input['receipt']) => call('receipt', input),
    simulate: (input: Input['simulate']) => call('simulate', input),
    contract: () => call('contract', {}),
  }
}
