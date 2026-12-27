import { decodeFunctionResult, keccak256, type Address, type Hash } from 'viem'
import { requireV3 as check, type V3Network } from '../../v3/config'
import { checkV3Quote } from '../../v3/intent'
import { parseV3 } from '../../v3/protocol'
import { V3Reader } from '../../v3/reader'
import { walletAbi, walletRuntimeHash } from '../contracts'
import { address, resolve, validateIntent } from './guards'
import { fees, review, transaction, verifyPlan } from './intent'
import { readState } from './read'
import { verifyReceipt } from './receipt'
import type { DelegateIntent, DelegatePlan, DelegateTx, V3Order } from './types'

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b))
    return false
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && equal(v, b[k as keyof typeof b]))
  )
}
async function eoa(reader: V3Reader, account: Address) {
  const code = await reader.client.getCode({ address: account, blockNumber: reader.head.number })
  check(
    !code || code === '0x',
    'EOA_REQUIRED',
    'Choose a dedicated external account with no delegated code.',
  )
}
async function simulate(reader: V3Reader, p: DelegateIntent, tx: DelegateTx, expected?: string) {
  const { client, head } = reader,
    blockNumber = head.number
  const args = {
    account: tx.from,
    ...(tx.to ? { to: tx.to } : {}),
    data: tx.data,
    value: 0n,
    blockNumber,
  }
  const [result, gas, price, balance] = await Promise.all([
    client.call(args),
    client.estimateGas(args),
    client.getGasPrice(),
    client.getBalance({ address: tx.from, blockNumber }),
  ])
  if (p.action === 'deploy') {
    check(
      result.data && keccak256(result.data) === walletRuntimeHash,
      'SIMULATION_MISMATCH',
      'Deployment simulation returned an unrecognized wallet.',
    )
  } else if ('marketId' in p || p.action === 'faucet') {
    const functionName = 'side' in p ? 'trade' : p.action
    check(
      result.data &&
        String(decodeFunctionResult({ abi: walletAbi, functionName, data: result.data })) === expected,
      'SIMULATION_MISMATCH',
      'The simulated token amount differs from this review.',
    )
  } else
    check(
      !result.data || result.data === '0x',
      'SIMULATION_MISMATCH',
      'Unexpected data from a wallet operation.',
    )
  const fee = fees(gas, price)
  check(
    balance > 0n && balance >= fee,
    'GAS_REQUIRED',
    'Fund the signing account with development network ETH for gas.',
  )
  return { gasUnits: String(gas), gasPriceWei: String(price), feeWei: String(fee) }
}

async function prepareAt(
  reader: V3Reader,
  slug: string,
  p: DelegateIntent,
  approved?: DelegatePlan,
): Promise<DelegatePlan> {
  const {
    net,
    header: { block },
  } = reader
  const candidate =
    p.action === 'configure' ? p.policy.agent : p.action === 'rotate' ? p.agent : undefined
  const [state, market, quote] = await Promise.all([
    p.action === 'deploy' ? undefined : readState(reader, slug, address(p.wallet)),
    'marketId' in p ? reader.market(p.marketId) : undefined,
    'side' in p ? reader.quote(p) : undefined,
    eoa(reader, address(p.from)),
    candidate ? eoa(reader, address(candidate)) : undefined,
    // Check the complete catalogue before giving an agent access by market ID.
    p.action === 'configure' ? reader.markets({}) : undefined,
  ])
  const snapshot = {
    block,
    ...(state ? { state } : {}),
    ...(market ? { market } : {}),
    ...(quote ? { quote } : {}),
  }
  const outcome = review(net, slug, p, snapshot)
  if (approved) {
    check(
      block.time < approved.expiresAt && approved.deadline <= outcome.deadline,
      'STALE_QUOTE',
      'The approval window has closed. Review again.',
      409,
    )
    check(
      equal(approved.state && { ...approved.state, block }, state) &&
        equal(approved.market, market) &&
        approved.amountMicro === outcome.amountMicro,
      'WALLET_CHANGED',
      'The wallet or market changed during review.',
      409,
    )
  }
  // Re-simulate the originally approved calldata, including its original deadline.
  const deadline = approved?.deadline ?? outcome.deadline
  const tx = transaction(net, p, deadline)
  const cost = await simulate(reader, p, tx, outcome.amountMicro)
  if (approved) {
    check(
      BigInt(cost.feeWei) * 100n <= BigInt(approved.feeWei) * 115n + 100n,
      'GAS_CHANGED',
      'The estimated fee increased by over 15%. Review again.',
      409,
    )
    check(tx.data === approved.transaction.data)
    return approved
  }
  return {
    slug,
    markets: net.address,
    chainId: net.chainId,
    ...snapshot,
    ...outcome,
    ...cost,
    transaction: tx,
    inputHash: keccak256(tx.data),
    broadcast: false,
  }
}

export function createDelegateClient(slug: string, local?: V3Network) {
  const net = resolve(slug, local)
  return Object.freeze({
    slug,
    chainId: net.chainId,
    markets: net.address,
    async read(wallet: Address) {
      const account = address(wallet)
      const reader = await V3Reader.open(net)
      const result = await readState(reader, slug, account)
      await reader.confirm()
      return result
    },
    async quote(order: V3Order) {
      const input = parseV3('quote', structuredClone(order))
      const reader = await V3Reader.open(net)
      const result = await reader.quote(input)
      checkV3Quote(input, result, net)
      await reader.confirm()
      return result
    },
    async prepare(intent: DelegateIntent): Promise<DelegatePlan> {
      const p = structuredClone(intent)
      validateIntent(p, net)
      const reader = await V3Reader.open(net)
      const plan = await prepareAt(reader, slug, p)
      await reader.confirm()
      verifyPlan(net, slug, p, plan)
      return plan
    },
    async preflight(intent: DelegateIntent, plan: DelegatePlan): Promise<DelegateTx> {
      const p = structuredClone(intent),
        approved = structuredClone(plan)
      const tx = verifyPlan(net, slug, p, approved)
      const reader = await V3Reader.open(net)
      const { height, hash, time } = approved.block
      const [original] = await Promise.all([
        reader.client.getBlock({ blockNumber: BigInt(height) }),
        prepareAt(reader, slug, p, approved),
      ])
      check(
        original.number === BigInt(height) &&
          original.hash === hash &&
          original.timestamp === BigInt(time) &&
          reader.head.number >= original.number &&
          reader.head.timestamp >= original.timestamp,
        'STALE_BLOCK',
        'The reviewed block is no longer canonical.',
        409,
      )
      await reader.confirm()
      check(
        net.chainId === 31337 || Date.now() / 1000 < approved.expiresAt,
        'STALE_QUOTE',
        'The approval expired during the final check.',
        409,
      )
      return tx
    },
    async receipt(intent: DelegateIntent, plan: DelegatePlan, hash: Hash) {
      const p = structuredClone(intent),
        approved = structuredClone(plan)
      parseV3('receipt', { hash })
      const tx = verifyPlan(net, slug, p, approved, true)
      const reader = await V3Reader.open(net)
      const result = await verifyReceipt(reader, p, approved, tx, hash.toLowerCase() as Hash)
      await reader.confirm()
      return result
    },
  })
}
