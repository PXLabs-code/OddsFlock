import { encodeFunctionData, getAddress, isAddress, isHash, keccak256, numberToHex } from 'viem/utils'
import type { Hex } from 'viem'
import { isRecord, parseInput, ServiceError, type Order, type Prepare } from '../../src/agents/protocol'
import { abi, runtimeHash } from '../../src/eth/contract'
import { vibenet } from '../../src/eth/deployment'
import { networks } from '../../src/web3/networks'
import { executionEstimate } from '../../src/eth/fees'
import { afterTradeBps, curveQuote, SEED, UNIT } from '../../src/eth/pricing'

const { chain: chainId, address: to } = vibenet
const now = () => Math.floor(Date.now() / 1000)

export function check(ok: unknown): asserts ok {
  if (!ok)
    throw new ServiceError(
      'UNVERIFIED_RESPONSE',
      'OddsFlock response failed local checks. Do not sign.',
      502,
    )
}
export function exact(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((v, i) => exact(actual[i], v))
    )
  if (!isRecord(expected)) return actual === expected
  return (
    isRecord(actual) &&
    Object.keys(expected).length === Object.keys(actual).length &&
    Object.keys(expected).every((k) => Object.hasOwn(actual, k) && exact(actual[k], expected[k]))
  )
}
export function decimal(value: unknown) {
  check(typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value))
  const n = BigInt(value)
  check(n < 1n << 256n)
  return n
}
export function seconds(value: unknown) {
  check(typeof value === 'string' && value.length === 24)
  const millis = Date.parse(value)
  check(millis % 1000 === 0 && new Date(millis).toISOString() === value)
  return millis / 1000
}

export function hash(value: unknown) {
  return typeof value === 'string' && isHash(value) && !/^0x0{64}$/.test(value)
}

export function reservePrice(reserves: unknown) {
  check(isRecord(reserves))
  const yesReserve = decimal(reserves.yesWei)
  const noReserve = decimal(reserves.noWei)
  check(yesReserve > 0n && noReserve > 0n && yesReserve < 1n << 120n && noReserve < 1n << 120n)
  // Every fill preserves or increases the initial product. The difference
  // between reserves can change only by whole outstanding shares.
  check(yesReserve * noReserve >= SEED * SEED && (yesReserve - noReserve) % UNIT === 0n)
  const total = yesReserve + noReserve
  const bps = Number((noReserve * 10000n + total / 2n) / total)
  return { yesReserve, noReserve, yesBps: Math.min(9999, Math.max(1, bps)) }
}

export function checkStamp(result: Record<string, unknown>, requireBlock = true) {
  check(
    chainId === 84538453 &&
      result.chainId === chainId &&
      isAddress(to) &&
      !/^0x0{40}$/i.test(to) &&
      result.contract === to &&
      result.runtimeHash === runtimeHash &&
      result.network === networks[chainId].name &&
      result.testnet === true &&
      result.currency === 'ETH' &&
      result.weiPerShare === String(UNIT) &&
      result.seedWei === String(SEED),
  )
  if (!requireBlock) return 0
  const block = result.block
  check(isRecord(block) && decimal(block.height) >= vibenet.block && hash(block.hash))
  const time = seconds(block.time)
  check(time >= now() - 45 && time <= now() + 15)
  return time
}

/** Reprice integer wei locally. Internal consistency cannot attest to the source block. */
export function checkQuote(order: Order, quote: unknown, blockTime: number) {
  check(isRecord(quote) && isRecord(quote.reserves))
  const { action, marketId, side, shares } = order
  check(
    quote.action === action &&
      quote.marketId === marketId &&
      quote.side === side &&
      quote.shares === shares,
  )
  const yes = side === 'YES',
    buy = action === 'buy',
    size = BigInt(shares)
  const pool = reservePrice(quote.reserves)
  const amount = curveQuote(pool, yes, buy, size)
  check(amount && quote.amountWei === String(amount) && quote.winningPayoutWei === String(size * UNIT))
  check(
    quote.beforeYesBps === pool.yesBps &&
      quote.afterYesBps === Number(afterTradeBps(pool, yes, buy, size, amount)),
  )
  const closes = seconds(quote.closesAt)
  const deadline = Math.min(blockTime + 90, closes - 1)
  check(
    closes > Math.max(now(), blockTime) + 5 &&
      deadline > now() + 3 &&
      quote.deadline === deadline &&
      seconds(quote.expiresAt) === deadline,
  )
  return { amount, deadline }
}

/** Validate a locally retained intent against a fresh response. Never spread API fields into a signer. */
export function verifyIntent(intent: Prepare, response: unknown) {
  const order = parseInput('prepare', { ...intent })
  check(isAddress(order.from) && !/^0x0{40}$/i.test(order.from))
  const from = getAddress(order.from)
  check(from !== to && isRecord(response) && response.mode === 'unsigned' && response.broadcast === false)
  const blockTime = checkStamp(response)
  check(exact(response.request, { ...order, from }))
  const { action } = order
  let data: Hex
  let payment = 0n
  if (action === 'buy' || action === 'sell') {
    const { amount, deadline } = checkQuote(order, response.quote, blockTime)
    const { expectedWei, limitWei, expectedNonce, shares, marketId, side } = order
    const limit = decimal(limitWei)
    const delta = action === 'buy' ? limit - amount : amount - limit
    check(
      amount === decimal(expectedWei) &&
        response.simulationResult === String(amount) &&
        delta >= 0n &&
        delta * 100n <= amount * 5n &&
        limit > 0n &&
        limit <= BigInt(shares) * UNIT,
    )
    if (action === 'buy') payment = limit
    data = encodeFunctionData({
      abi,
      functionName: action,
      args: [
        BigInt(marketId),
        side === 'YES',
        BigInt(shares),
        limit,
        BigInt(deadline),
        decimal(expectedNonce),
      ],
    })
  } else {
    check(response.quote === undefined)
    const simulated = response.simulationResult
    if (action === 'openRound') {
      check(order.confirmSeedWei === String(SEED) && decimal(simulated) > 0n)
      payment = SEED
      data = encodeFunctionData({ abi, functionName: action, args: [BigInt(order.kind)] })
    } else {
      if (action === 'settleRound') check(simulated === '1' || simulated === '2')
      else if (action === 'claimLiquidity') check(decimal(simulated) > 0n)
      else check(decimal(simulated) % UNIT === 0n)
      data = encodeFunctionData({ abi, functionName: action, args: [BigInt(order.marketId)] })
    }
  }
  const fee = response.estimate
  check(isRecord(fee))
  const units = decimal(fee.gasUnits),
    gasPrice = decimal(fee.gasPriceWei)
  check(units > 0n && units <= 2_000_000n && gasPrice <= 500_000_000_000n)
  check(exact(fee, executionEstimate(order, decimal(response.simulationResult), units, gasPrice)))
  const transaction = Object.freeze({ chainId, from, to, value: numberToHex(payment), data })
  check(exact(response.transaction, transaction) && response.inputHash === keccak256(data))
  return transaction
}
