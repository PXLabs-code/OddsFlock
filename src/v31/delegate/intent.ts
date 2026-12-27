import { encodeDeployData, isAddressEqual, keccak256, type Hex } from 'viem'
import { identity, requireV3 as check, type V3Network } from '../../v3/config'
import { amount, checkMarket, checkV3Quote, payout, testHeader } from '../../v3/intent'
import { dollar, faucetAmount } from '../../v3/protocol'
import { walletAbi } from '../contracts'
import {
  claimData,
  configureData,
  faucetData,
  revokeData,
  rotateData,
  tradeData,
  withdrawData,
} from '../contracts/calls'
import { walletBytecode } from '../contracts/wallet-bytecode'
import { address, checkState, encodePolicy, fields, resolve, sameBlock, validateIntent } from './guards'
import type {
  DelegateIntent,
  DelegatePlan,
  DelegateState,
  DelegateTx,
  V3Block,
  V3Market,
  V3Order,
  V3Quote,
} from './types'

type Trade = Extract<DelegateIntent, V3Order>
type Snapshot = { block: V3Block; state?: DelegateState; market?: V3Market; quote?: V3Quote }
const bps = 10_000n

/** Mirror the on-chain upper/lower bounds, using integer reserve ratios.
 * Check the worst permitted buy, not just the current executable amount. */
function checkTrade(p: Trade, s: DelegateState, m: V3Market, q: V3Quote, net: V3Network, owner: boolean) {
  checkV3Quote(p, q, net, s.block.time)
  check(
    m.status === 'open' &&
      sameBlock(q.block, s.block) &&
      q.closesAt === m.closesAt &&
      q.yesReserveMicro === m.yesReserveMicro &&
      q.noReserveMicro === m.noReserveMicro,
  )
  check(
    q.amountMicro === p.expectedMicro,
    'QUOTE_CHANGED',
    'The current on-chain quote changed. Review a fresh order.',
    409,
  )
  const policy = s.policy,
    buy = p.action === 'buy',
    yes = p.side === 'YES'
  const pos = s.positions[p.marketId - 1],
    shares = BigInt(p.shares)
  const limit = amount(p.limitMicro)
  if (buy)
    check(
      limit <= amount(s.balanceMicro),
      'INSUFFICIENT_BALANCE',
      'The wallet cannot cover this maximum purchase.',
    )
  else
    check(
      !pos.claimed && amount(yes ? pos.yes : pos.no) >= shares,
      'INSUFFICIENT_POSITION',
      'The wallet does not hold enough shares.',
    )
  if (owner) {
    check(!buy, 'OWNER_EXIT_ONLY', 'The owner may close positions but cannot buy for this wallet.')
    return
  }
  check(
    policy && (yes ? policy.yesIds : policy.noIds).includes(p.marketId),
    'OUT_OF_SCOPE',
    'The market or side is outside this delegation.',
  )
  const face = shares * dollar
  check(
    limit <= amount(policy.perTradeMicro) && amount(q.amountMicro) <= amount(policy.perTradeMicro),
    'TRADE_LIMIT',
    'The order exceeds the per-trade allowance.',
  )
  check(
    buy
      ? limit * bps <= face * BigInt(policy.maxBuyBps)
      : limit * bps >= face * BigInt(policy.minSellBps),
    'PRICE_LIMIT',
    'The limit violates the authorized price range.',
  )
  const y = amount(m.yesReserveMicro),
    n = amount(m.noReserveMicro)
  const scaled = limit * bps * (y + n),
    notional = face * (yes ? n : y)
  const maxSlip = BigInt(policy.maxSlippageBps)
  check(
    buy ? scaled <= notional * (bps + maxSlip) : scaled >= notional * (bps - maxSlip),
    'SLIPPAGE_LIMIT',
    'Price impact plus the order limit exceeds authorized slippage.',
  )
  if (buy) {
    check(
      limit + amount(s.spentMicro) <= amount(policy.budgetMicro),
      'BUDGET_LIMIT',
      'This purchase exceeds the lifetime buy budget.',
    )
    check(
      limit + amount(s.dailySpentMicro) <= amount(policy.dailyMicro),
      'DAILY_LIMIT',
      'This purchase exceeds the UTC daily buy budget.',
    )
    check(
      limit + amount(s.riskMicro) <= amount(policy.maxRiskMicro),
      'RISK_LIMIT',
      'This purchase exceeds the open cost and realized loss limit.',
    )
  }
}

export function review(net: V3Network, slug: string, p: DelegateIntent, snapshot: Snapshot) {
  const { block, state: s, market: m, quote: q } = snapshot
  const time = block.time,
    from = address(p.from)
  let deadline = time + 90,
    amountMicro: string | undefined
  check(!!q === 'side' in p && !!m === 'marketId' in p && !!s === (p.action !== 'deploy'))
  if (p.action !== 'deploy') {
    check(s)
    checkState(net, slug, p.wallet, s, block)
    const owner = isAddressEqual(s.owner, from)
    check(
      s.nonce === p.expectedNonce,
      'NONCE_CHANGED',
      'Review the new wallet authorization and nonce.',
      409,
    )
    const a = s.policy
    if (!owner) {
      check(
        'marketId' in p && a && isAddressEqual(a.agent, from),
        'NOT_AUTHORIZED',
        'Only the owner or current authorized agent can act.',
      )
      check(s.active, 'EXPIRED', 'The delegation has expired.')
      deadline = Math.min(deadline, a.expiresAt - 1)
    }
    if ('marketId' in p) {
      check(m && m.marketId === p.marketId)
      checkMarket(net, m, s.positions.length, time)
      if (p.action === 'claim') {
        const pos = s.positions[p.marketId - 1]
        check(
          m.result && !pos.claimed && amount(pos.yes) + amount(pos.no) > 0n,
          'NOT_CLAIMABLE',
          'A resolved, unclaimed position is required.',
        )
        if (!owner)
          check(
            a &&
              (pos.yes === '0' || a.yesIds.includes(p.marketId)) &&
              (pos.no === '0' || a.noIds.includes(p.marketId)),
            'OUT_OF_SCOPE',
            'All positions in this market must be authorized to claim.',
          )
        amountMicro = String(payout(m.result, pos))
      } else {
        check(q)
        checkTrade(p, s, m, q, net, owner)
        amountMicro = q.amountMicro
        deadline = Math.min(deadline, q.deadline)
      }
    } else if (p.action === 'configure') {
      encodePolicy(p.policy, s.positions.length)
      deadline = Math.min(deadline, p.policy.expiresAt - 1)
    } else if (p.action === 'revoke') {
      check(a, 'NO_POLICY', 'The delegation has already been removed.')
    } else if (p.action === 'rotate') {
      check(
        a && s.active && !isAddressEqual(a.agent, p.agent),
        'INVALID_AGENT',
        'An active policy and different replacement agent are required.',
      )
      deadline = Math.min(deadline, a.expiresAt - 1)
    } else if (p.action === 'withdraw') {
      check(
        amount(p.amountMicro) <= amount(s.balanceMicro),
        'INSUFFICIENT_BALANCE',
        'The wallet cannot cover this withdrawal.',
      )
      amountMicro = p.amountMicro
    } else {
      check(!s.faucetClaimed, 'FAUCET_CLAIMED', 'The wallet already received test tokens.')
      amountMicro = String(faucetAmount)
    }
  }
  const expiresAt = Math.min(time + 40, deadline - 3)
  check(
    expiresAt > time + 2,
    'STALE_QUOTE',
    'Insufficient time for review. Refresh the order or authorization.',
    409,
  )
  return { deadline, expiresAt, ...(amountMicro !== undefined ? { amountMicro } : {}) }
}

export function transaction(net: V3Network, p: DelegateIntent, deadline: number): DelegateTx {
  const from = address(p.from),
    chainId = net.chainId,
    value = '0x0' as const
  if (p.action === 'deploy') {
    const data = encodeDeployData({ abi: walletAbi, bytecode: walletBytecode, args: [net.address] })
    return { chainId, from, data, value }
  }
  let data: Hex
  switch (p.action) {
    case 'faucet':
      data = faucetData()
      break
    case 'revoke':
      data = revokeData()
      break
    case 'rotate':
      data = rotateData(p.agent)
      break
    case 'configure':
      data = configureData(encodePolicy(p.policy, 64))
      break
    case 'withdraw':
      data = withdrawData(amount(p.amountMicro))
      break
    case 'claim':
      data = claimData(BigInt(p.marketId), amount(p.expectedNonce))
      break
    case 'buy':
    case 'sell':
      data = tradeData({
        id: BigInt(p.marketId),
        yes: p.side === 'YES',
        buy: p.action === 'buy',
        shares: BigInt(p.shares),
        limitMicro: amount(p.limitMicro),
        deadline: BigInt(deadline),
        nonce: amount(p.expectedNonce),
      })
      break
  }
  return { chainId, from, to: address(p.wallet), data, value }
}

export function fees(gas: bigint, price: bigint) {
  const cost = gas * price
  check(
    gas > 0n &&
      gas <= 3_000_000n &&
      price >= 0n &&
      price <= 500_000_000_000n &&
      cost <= 5_000_000_000_000_000n,
    'FEE_LIMIT',
    'The simulated fee exceeds the test transaction safety cap.',
  )
  return cost
}

export function verifyPlan(
  net: V3Network,
  slug: string,
  p: DelegateIntent,
  plan: DelegatePlan,
  historical = false,
) {
  validateIntent(p, net)
  check(
    plan.slug === slug &&
      plan.chainId === net.chainId &&
      plan.markets === net.address &&
      plan.broadcast === false,
    'WRONG_SERIES',
    'The plan belongs to a different market series.',
  )
  const now = historical || net.chainId === 31337 ? plan.block.time : Date.now() / 1000
  testHeader(net, { ...identity(net), block: plan.block }, now)
  const result = review(net, slug, p, plan)
  check(
    plan.expiresAt === result.expiresAt &&
      plan.deadline === result.deadline &&
      plan.amountMicro === result.amountMicro,
  )
  check(now < plan.expiresAt, 'STALE_QUOTE', 'Refresh this review before signing.', 409)
  check(fees(amount(plan.gasUnits), amount(plan.gasPriceWei)) === amount(plan.feeWei))
  const tx = transaction(net, p, result.deadline)
  fields(plan.transaction, Object.keys(tx))
  check(
    keccak256(tx.data) === plan.inputHash &&
      Object.entries(tx).every(([k, v]) => plan.transaction[k as keyof DelegateTx] === v),
    'TRANSACTION_MISMATCH',
    'The unsigned transaction differs from the requested action.',
  )
  return Object.freeze(tx)
}

/** Synchronous structural and economic checks only. Always preflight against the chain before signing. */
export function verifyDelegateIntent(
  intent: DelegateIntent,
  plan: DelegatePlan,
  local?: V3Network,
): DelegateTx {
  const snap = structuredClone(plan)
  return verifyPlan(resolve(snap.slug, local), snap.slug, structuredClone(intent), snap)
}
