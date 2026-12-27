import { getAddress, isAddress, isAddressEqual, zeroAddress, type Address } from 'viem'
import { isRecord } from '../../agents/protocol'
import { assertNetwork, isLocal, publicV3, requireV3 as check, type V3Network } from '../../v3/config'
import { amount, checkMarketCount, checkPosition } from '../../v3/intent'
import { parseV3 } from '../../v3/protocol'
import { marketMask, type Policy } from '../contracts/calls'
import { seriesBySlug } from '../series/registry'
import type { DelegateIntent, DelegatePolicy, DelegateState, V3Block } from './types'

export function fields(value: unknown, keys: string[]) {
  check(
    isRecord(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((k) => Object.hasOwn(value, k)),
    'INVALID_FIELDS',
    'Only the documented public fields are accepted.',
  )
}
export function address(a: unknown): Address {
  check(
    typeof a === 'string' && isAddress(a) && a !== zeroAddress,
    'INVALID_ADDRESS',
    'Provide a public nonzero address.',
  )
  return getAddress(a)
}
export function resolve(slug: string, local?: V3Network): V3Network {
  if (local !== undefined) {
    const net = Object.freeze(structuredClone(local))
    fields(net, Object.keys(publicV3))
    check(
      slug === 'local' &&
        net.chainId === 31337 &&
        typeof net.block === 'bigint' &&
        typeof net.rpc === 'string' &&
        isLocal(net.rpc),
      'UNSUPPORTED_DEPLOYMENT',
      'Local testing requires isolated loopback chain 31337.',
    )
    assertNetwork(net)
    return net
  }
  const item = seriesBySlug(slug)
  check(
    item && item.net.chainId === 84538453,
    'UNSUPPORTED_DEPLOYMENT',
    'Select a published market series.',
  )
  assertNetwork(item.net)
  return item.net
}
export const sameBlock = (a: V3Block, b: V3Block) =>
  a.height === b.height && a.hash === b.hash && a.time === b.time

export function validAgent(agent: Address, owner: Address, wallet: Address, net: V3Network) {
  check(
    ![owner, wallet, net.oracle, net.address].some((a) => isAddressEqual(address(agent), a)),
    'INVALID_AGENT',
    'Use a distinct external agent account.',
  )
}
export function encodePolicy(p: DelegatePolicy, count: number): Policy {
  fields(p, [
    'agent',
    'expiresAt',
    'yesIds',
    'noIds',
    'budgetMicro',
    'dailyMicro',
    'perTradeMicro',
    'maxRiskMicro',
    'maxBuyBps',
    'minSellBps',
    'maxSlippageBps',
  ])
  const mask = (ids: number[]) => {
    check(
      Array.isArray(ids) &&
        ids.length <= count &&
        Object.keys(ids).length === ids.length &&
        new Set(ids).size === ids.length &&
        ids.every((id) => Number.isSafeInteger(id) && id >= 1 && id <= count),
      'INVALID_SCOPE',
      'Select unique market IDs in this series.',
    )
    return marketMask(ids)
  }
  const yesMask = mask(p.yesIds),
    noMask = mask(p.noIds)
  check(
    (yesMask | noMask) !== 0n && Number.isSafeInteger(p.expiresAt) && p.expiresAt > 0,
    'INVALID_POLICY',
    'Select markets and a valid UTC expiry in seconds.',
  )
  check(
    [p.maxBuyBps, p.minSellBps, p.maxSlippageBps].every(
      (b) => Number.isSafeInteger(b) && b >= 0 && b <= 10000,
    ) &&
      p.maxBuyBps > 0 &&
      p.minSellBps > 0,
    'INVALID_POLICY',
    'Price and slippage limits must be integer basis points.',
  )
  const positive = (s: string) => {
    const n = amount(s)
    check(n > 0n, 'INVALID_POLICY', 'All budget and risk limits must be positive.')
    return n
  }
  return {
    agent: address(p.agent),
    yesMask,
    noMask,
    expiresAt: BigInt(p.expiresAt),
    budgetMicro: positive(p.budgetMicro),
    dailyMicro: positive(p.dailyMicro),
    perTradeMicro: positive(p.perTradeMicro),
    maxRiskMicro: positive(p.maxRiskMicro),
    maxBuyBps: p.maxBuyBps,
    minSellBps: p.minSellBps,
    maxSlippageBps: p.maxSlippageBps,
  }
}
export function decodePolicy(p: Policy, count: number): DelegatePolicy | null {
  const {
    agent,
    expiresAt,
    yesMask,
    noMask,
    budgetMicro,
    dailyMicro,
    perTradeMicro,
    maxRiskMicro,
    maxBuyBps,
    minSellBps,
    maxSlippageBps,
  } = p
  if (agent === zeroAddress) {
    check(Object.values(p).every((x) => x === zeroAddress || x === 0n || x === 0))
    return null
  }
  const ids = (mask: bigint) => {
    check(mask >> BigInt(count) === 0n)
    return Array.from({ length: count }, (_, i) => i + 1).filter(
      (id) => !!(mask & (1n << BigInt(id - 1))),
    )
  }
  return {
    agent,
    expiresAt: Number(expiresAt),
    yesIds: ids(yesMask),
    noIds: ids(noMask),
    budgetMicro: String(budgetMicro),
    dailyMicro: String(dailyMicro),
    perTradeMicro: String(perTradeMicro),
    maxRiskMicro: String(maxRiskMicro),
    maxBuyBps,
    minSellBps,
    maxSlippageBps,
  }
}
export function checkState(net: V3Network, slug: string, wallet: Address, s: DelegateState, b: V3Block) {
  check(
    s.slug === slug &&
      s.chainId === net.chainId &&
      s.markets === net.address &&
      s.wallet === address(wallet) &&
      sameBlock(s.block, b),
  )
  check(address(s.owner) !== s.wallet && s.owner === address(s.owner))
  check(typeof s.faucetClaimed === 'boolean' && Array.isArray(s.positions))
  checkMarketCount(net, s.positions.length)
  for (let i = 0; i < s.positions.length; i++) checkPosition(s.positions[i], i + 1)
  amount(s.balanceMicro)
  check(
    amount(s.marketNonce) <= amount(s.nonce) &&
      amount(s.dailySpentMicro) <= amount(s.spentMicro) &&
      amount(s.riskMicro) === amount(s.openCostMicro) + amount(s.lossMicro) &&
      amount(s.riskMicro) <= amount(s.spentMicro),
  )
  if (s.policy !== null) {
    const p = encodePolicy(s.policy, s.positions.length)
    validAgent(p.agent, s.owner, s.wallet, net)
  }
  check(s.active === (s.policy !== null && s.policy.expiresAt > b.time))
}
export function validateIntent(p: DelegateIntent, net: V3Network) {
  check(isRecord(p), 'INVALID_INTENT', 'Provide one unsigned action.')
  const from = address(p.from)
  if (p.action === 'deploy') return fields(p, ['from', 'action'])
  const keys = ['from', 'action', 'wallet', 'expectedNonce']
  const wallet = address(p.wallet)
  amount(p.expectedNonce)
  check(!isAddressEqual(from, wallet))
  switch (p.action) {
    case 'faucet':
    case 'revoke':
      return fields(p, keys)
    case 'configure':
      fields(p, [...keys, 'policy'])
      encodePolicy(p.policy, 64)
      return validAgent(p.policy.agent, from, wallet, net)
    case 'rotate':
      fields(p, [...keys, 'agent'])
      return validAgent(p.agent, from, wallet, net)
    case 'withdraw':
      fields(p, [...keys, 'amountMicro'])
      check(amount(p.amountMicro) > 0n, 'INVALID_AMOUNT', 'Enter a positive test-token amount.')
      return
    case 'claim':
      fields(p, [...keys, 'marketId'])
      parseV3('prepare', { action: 'claim', from, marketId: p.marketId })
      return
    case 'buy':
    case 'sell': {
      fields(p, [...keys, 'marketId', 'side', 'shares', 'expectedMicro', 'limitMicro'])
      const { action, side, marketId, shares, expectedMicro, limitMicro, expectedNonce } = p
      parseV3('prepare', {
        from,
        action,
        side,
        marketId,
        shares,
        expectedMicro,
        limitMicro,
        expectedNonce,
      })
      return
    }
    default:
      check(false, 'INVALID_ACTION', 'Unsupported delegate action.')
  }
}
