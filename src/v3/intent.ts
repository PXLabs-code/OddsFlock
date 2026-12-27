import { encodeFunctionData, getAddress, zeroHash, isHash, isAddressEqual, keccak256 } from 'viem'
import { curveQuote, afterTradeBps } from '../eth/pricing'
import { isRecord } from '../agents/protocol'
import { abi } from './contract'
import { identity, publicV3, requireV3 as check, assertNetwork, type V3Network } from './config'
import { pinnedTerms } from '../v31/series/pins'
import { dollar, dollarsE8, faucetAmount, parseV3 } from './protocol'
import { isOracleAsset, observedAt, oracleFinalityDelay } from './oracle'
import type {
  Header,
  V3Intent,
  V3Plan,
  V3Order,
  V3Quote,
  V3Transaction,
  V3Base,
  V3Market,
  V3Position,
} from './types'

export function amount(s: unknown) {
  check(typeof s === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(s) && BigInt(s) < 1n << 256n)
  return BigInt(s)
}
export function testIdentity(net: V3Network, result: V3Base) {
  const pinned = identity(net)
  check(Object.entries(pinned).every(([k, v]) => result[k as keyof V3Base] === v))
}
export function testHeader(net: V3Network, data: Header, now?: number) {
  testIdentity(net, data)
  const { block: b } = data
  check(
    isRecord(b) &&
      typeof b.hash === 'string' &&
      isHash(b.hash) &&
      b.hash !== zeroHash &&
      amount(b.height) >= net.block &&
      Number.isSafeInteger(b.time) &&
      b.time > 0,
  )
  const t = now ?? (net.chainId === 31337 ? b.time : Date.now() / 1000)
  check(
    b.time <= t + 5 && b.time > t - 45,
    'STALE_BLOCK',
    'The referenced block is stale. Refresh and review a new quote.',
    409,
  )
}
export function bps(yes: bigint, no: bigint) {
  check(yes > 0n && no > 0n && yes < 1n << 120n && no < 1n << 120n)
  return Math.min(9999, Math.max(1, Number((no * 10000n + (yes + no) / 2n) / (yes + no))))
}
// One traded share changes the reserve difference by exactly one unit.
// Rounding in the pool's favor can increase its product, never decrease it.
const seed = 10_000n * dollar
function checkReserves(yes: bigint, no: bigint, yesBps: number) {
  check(bps(yes, no) === yesBps && yes * no >= seed * seed && (yes - no) % dollar === 0n)
}

// The bytecode does not commit to constructor arguments. Bind each public ID
// to the release manifest, including its ordering and exact integer strike.
export function checkMarketCount(net: V3Network, count: number) {
  check(
    Number.isSafeInteger(count) &&
      count >= 1 &&
      count <= 64 &&
      (net.chainId === 31337 || count === pinnedTerms(net.address)?.length),
    'UNVERIFIED_DEPLOYMENT',
    'The market count differs from the pinned release.',
    503,
  )
}
export function terms(net: V3Network, id: number) {
  check(Number.isSafeInteger(id) && id >= 1 && id <= 64)
  if (net.chainId === 31337) return undefined
  const row = pinnedTerms(net.address)?.[id - 1]
  check(row, 'UNVERIFIED_MARKET', 'Unknown market in the pinned release.')
  return row
}
export function marketQuestion(m: Pick<V3Market, 'asset' | 'closesAt' | 'targetE8'>) {
  return (
    m.asset +
    ' / USD ≥ $' +
    dollarsE8(m.targetE8) +
    ' · ' +
    new Date(observedAt(m.closesAt) * 1000).toISOString().slice(0, 16).replace('T', ' ') +
    ' UTC close'
  )
}
export function checkMarket(net: V3Network, m: V3Market, count: number, time: number) {
  const row = terms(net, m.marketId)
  check(
    m.marketId <= count &&
      (!row || (row.asset === m.asset && row.targetE8 === m.targetE8 && row.closesAt === m.closesAt)),
    'UNVERIFIED_MARKET',
    'The market does not match the pinned release.',
  )
  check(isOracleAsset(m.asset) && amount(m.targetE8) > 0n && amount(m.targetE8) <= 10n ** 20n)
  check(
    m.candleEndsAt === observedAt(m.closesAt) &&
      m.submitBefore === m.closesAt + 86400 &&
      m.question === marketQuestion(m),
  )
  const yes = amount(m.yesReserveMicro),
    no = amount(m.noReserveMicro),
    collateral = amount(m.collateralMicro)
  checkReserves(yes, no, m.yesBps)
  check(m.noBps === 10000 - m.yesBps)
  amount(m.volumeMicro)
  if (m.result === null) {
    check(collateral >= yes && collateral >= no && (collateral - yes) % dollar === 0n)
  } else check(collateral % (m.result === 'VOID' ? dollar / 2n : dollar) === 0n)
  const price = amount(m.priceE8)
  check(
    isHash(m.proofHash) &&
      Number.isSafeInteger(m.sourceMarketId) &&
      m.sourceMarketId >= 0 &&
      m.sourceMarketId <= count,
  )
  if (m.sourceMarketId) {
    const source = terms(net, m.sourceMarketId)
    check(!source || (source.asset === m.asset && source.closesAt === m.closesAt))
    check(
      price > 0n &&
        price <= 10n ** 20n &&
        m.observedAt === m.candleEndsAt &&
        m.proofHash !== zeroHash &&
        time >= m.observedAt + oracleFinalityDelay,
    )
    check(m.sourceMarketId !== m.marketId || m.result !== null)
  } else check(price === 0n && m.observedAt === 0 && m.proofHash === zeroHash)
  if (m.result === 'VOID') check(!price && time >= m.submitBefore)
  else if (m.result !== null)
    check(price > 0n && m.result === (price >= BigInt(m.targetE8) ? 'YES' : 'NO'))
  check(
    m.status ===
      (m.result === 'VOID' ? 'void' : m.result ? 'resolved' : time >= m.closesAt ? 'closed' : 'open'),
  )
}
export function checkSource(m: V3Market, source: V3Market | undefined) {
  check(
    source &&
      source.marketId === m.sourceMarketId &&
      source.sourceMarketId === source.marketId &&
      (source.result === 'YES' || source.result === 'NO') &&
      source.asset === m.asset &&
      source.closesAt === m.closesAt &&
      source.priceE8 === m.priceE8 &&
      source.observedAt === m.observedAt &&
      source.proofHash === m.proofHash,
  )
}
export function payout(result: NonNullable<V3Market['result']>, pos: Pick<V3Position, 'yes' | 'no'>) {
  const yes = amount(pos.yes),
    no = amount(pos.no)
  return result === 'VOID' ? (yes + no) * (dollar / 2n) : (result === 'YES' ? yes : no) * dollar
}
export function checkPosition(p: V3Position, id: number) {
  check(p.marketId === id && typeof p.claimed === 'boolean')
  const paid = amount(p.payoutMicro)
  const yes = amount(p.yes),
    no = amount(p.no)
  if (p.claimed)
    check(yes + no > 0n && (['YES', 'NO', 'VOID'] as const).some((r) => payout(r, p) === paid))
  else check(paid === 0n)
}
export function checkV3Quote(req: V3Order, q: V3Quote, net: V3Network, now?: number) {
  testHeader(net, q, now)
  const { marketId, action, side, shares } = req
  check(q.marketId === marketId && q.action === action && q.side === side && q.shares === shares)
  const yesReserve = amount(q.yesReserveMicro),
    noReserve = amount(q.noReserveMicro)
  const reserves = { yesReserve, noReserve }
  checkReserves(yesReserve, noReserve, q.beforeYesBps)
  const size = BigInt(shares),
    yes = side === 'YES',
    buy = action === 'buy'
  const cost = curveQuote(reserves, yes, buy, size, dollar)
  check(cost !== undefined && cost === amount(q.amountMicro) && amount(q.winningMicro) === size * dollar)
  check(Number(afterTradeBps(reserves, yes, buy, size, cost, dollar)) === q.afterYesBps)
  const row = terms(net, q.marketId)
  check(
    (!row || q.closesAt === row.closesAt) &&
      Number.isSafeInteger(q.closesAt) &&
      q.closesAt > q.block.time + 5 &&
      q.deadline === Math.min(q.block.time + 90, q.closesAt - 1),
  )
}
export function encodeV3(intent: V3Intent, deadline: number, net: V3Network): V3Transaction {
  const { action } = intent
  const data =
    action === 'faucet'
      ? encodeFunctionData({ abi, functionName: 'faucet' })
      : action === 'settle'
        ? encodeFunctionData({
            abi,
            functionName: 'settle',
            args: [BigInt(intent.marketId), intent.proof],
          })
        : 'side' in intent
          ? encodeFunctionData({
              abi,
              functionName: intent.action,
              args: [
                BigInt(intent.marketId),
                intent.side === 'YES',
                BigInt(intent.shares),
                BigInt(intent.limitMicro),
                BigInt(deadline),
                BigInt(intent.expectedNonce),
              ],
            })
          : encodeFunctionData({ abi, functionName: intent.action, args: [BigInt(intent.marketId)] })
  return { from: getAddress(intent.from), to: net.address, chainId: net.chainId, value: '0x0', data }
}
/** Only sign the returned frozen fields after independent chain and budget checks.
 * No supplied tx fields, including approval, gas override, or custom call target, are forwarded. */
export function verifyV3Intent(intent: V3Intent, plan: V3Plan, net: V3Network = publicV3, now?: number) {
  assertNetwork(net)
  parseV3('prepare', intent)
  const row = 'marketId' in intent ? terms(net, intent.marketId) : undefined
  testHeader(net, plan, now)
  const { transaction: tx, deadline } = plan
  check(
    plan.broadcast === false &&
      Number.isSafeInteger(deadline) &&
      deadline > plan.block.time &&
      deadline <= plan.block.time + 90,
  )
  check(
    deadline > (now ?? (net.chainId === 31337 ? plan.block.time : Date.now() / 1000)) + 2,
    'STALE_QUOTE',
    'Refresh the quote and verify the nonce again.',
    409,
  )
  const result = amount(plan.simulationResult)
  if ('side' in intent) {
    const q = plan.quote
    check(
      q &&
        q.block.height === plan.block.height &&
        q.block.hash === plan.block.hash &&
        q.block.time === plan.block.time &&
        deadline === q.deadline,
    )
    checkV3Quote(intent, q, net, now)
    check(q.amountMicro === intent.expectedMicro && result === BigInt(intent.expectedMicro))
  } else {
    const firstProof = intent.action === 'settle' && intent.proof !== '0x'
    check(plan.quote === undefined && (firstProof || deadline === plan.block.time + 90))
    if (row) {
      check(plan.block.time >= observedAt(row.closesAt) + oracleFinalityDelay)
      if (firstProof) check(deadline === Math.min(plan.block.time + 90, row.closesAt + 86400 - 1))
      if (intent.action === 'voidMarket') check(plan.block.time >= row.closesAt + 86400)
    }
    if (intent.action === 'faucet') check(result === faucetAmount)
    if (intent.action === 'settle') check(result === 1n || result === 2n)
    if (intent.action === 'voidMarket') check(result === 3n)
    if (intent.action === 'claim') check(result % (dollar / 2n) === 0n)
  }
  const gas = amount(plan.gasUnits),
    price = amount(plan.gasPriceWei)
  check(gas > 0n && gas <= 2_000_000n && price <= 500_000_000_000n && gas * price === amount(plan.feeWei))
  const built = encodeV3(intent, deadline, net)
  check(
    isRecord(tx) &&
      Object.keys(tx).length === 5 &&
      isAddressEqual(tx.to, net.address) &&
      Object.entries(built).every(([k, v]) => tx[k as keyof V3Transaction] === v),
  )
  check(keccak256(built.data) === plan.inputHash)
  return Object.freeze(built)
}
