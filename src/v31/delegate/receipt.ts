import {
  decodeEventLog,
  encodeAbiParameters,
  getContractAddress,
  isAddressEqual,
  toEventSelector,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  zeroAddress,
  zeroHash,
  type Abi,
  type Address,
  type Hash,
  type TransactionReceipt,
} from 'viem'
import { ServiceError } from '../../agents/protocol'
import { requireV3 as check } from '../../v3/config'
import { abi } from '../../v3/contract'
import { amount } from '../../v3/intent'
import { dollar } from '../../v3/protocol'
import { stamp, type V3Reader } from '../../v3/reader'
import { walletAbi } from '../contracts'
import { configureData } from '../contracts/calls'
import { address, decodePolicy, encodePolicy } from './guards'
import { walletOwner } from './read'
import type { DelegateIntent, DelegatePlan, DelegateReceipt, DelegateTx } from './types'

// All indexed fields in these two ABIs are fixed-width integers or addresses.
// Compare the entire expected byte stream, rejecting stray events and trailing data.
function event(
  log: TransactionReceipt['logs'][number],
  emitter: Address,
  events: Abi,
  name: string,
  values: unknown[],
) {
  const def = events.find((x) => x.type === 'event' && x.name === name)
  check(
    def?.type === 'event' &&
      log &&
      isAddressEqual(log.address, emitter) &&
      def.inputs.length === values.length,
  )
  const topics = [toEventSelector(def)]
  const inputs = [],
    args = []
  for (const [i, item] of def.inputs.entries()) {
    if (item.indexed) topics.push(encodeAbiParameters([item], [values[i]]))
    else {
      inputs.push(item)
      args.push(values[i])
    }
  }
  const expected = inputs.length ? encodeAbiParameters(inputs, args) : '0x'
  check(
    log.data === expected &&
      topics.length === log.topics.length &&
      topics.every((x, i) => x === log.topics[i]),
    'EVENT_MISMATCH',
    'The receipt events do not match the approved wallet operation.',
  )
}
// These three owner calls do not carry the wallet nonce in calldata. A valid
// trade or claim can be mined while the owner is looking at the wallet prompt.
// Only accept drift proved by market accounting and the exact resulting policy.
async function policyNonce(
  reader: V3Reader,
  r: TransactionReceipt,
  p: DelegateIntent,
  plan: DelegatePlan,
  hashes: readonly Hash[],
) {
  if (p.action !== 'configure' && p.action !== 'rotate' && p.action !== 'revoke') return
  const s = plan.state
  check(s && r.logs.length === 1)
  const expected = amount(p.expectedNonce) + 1n
  const topic = r.logs[0].topics.at(-1)
  check(topic && /^0x[0-9a-f]{64}$/.test(topic), 'EVENT_MISMATCH')
  const recorded = BigInt(topic)
  check(recorded >= expected, 'EVENT_MISMATCH')
  const wallet = { address: s.wallet, abi: walletAbi, blockNumber: r.blockNumber }
  const market = { ...reader.at, blockNumber: r.blockNumber }
  const { client } = reader
  const end = await client.readContract({ ...wallet, functionName: 'nonce' })
  if (recorded === expected && end === expected) return expected
  const [current, traded, positions] = await Promise.all([
    client.readContract({ ...wallet, functionName: 'policy' }),
    client.readContract({ ...market, functionName: 'nonces', args: [s.wallet] }),
    client.readContract({
      ...market,
      functionName: 'positionsPage',
      args: [s.wallet, 0n, BigInt(s.positions.length)],
    }),
  ])
  check(
    end >= recorded && positions.length === s.positions.length && traded >= amount(s.marketNonce),
    'EVENT_MISMATCH',
  )
  // Each newly claimed market and each executed trade consumes exactly one
  // wallet nonce. No intervening configuration, rotation or revocation is allowed.
  let changes = traded - amount(s.marketNonce)
  for (const [i, pos] of positions.entries()) {
    check(!s.positions[i].claimed || pos.claimed, 'EVENT_MISMATCH')
    if (pos.claimed && !s.positions[i].claimed) changes++
  }
  check(end === expected + changes, 'EVENT_MISMATCH')
  if (p.action === 'revoke') check(decodePolicy(current, positions.length) === null, 'EVENT_MISMATCH')
  else {
    const policy =
      p.action === 'configure'
        ? p.policy
        : p.action === 'rotate' && s.policy && { ...s.policy, agent: p.agent }
    check(
      policy && configureData(current) === configureData(encodePolicy(policy, positions.length)),
      'EVENT_MISMATCH',
    )
  }
  if (end !== recorded) {
    // Account for any later use of the same wallet within this block. Bound the
    // work and stay within the SDK's existing read-only receipt allowlist.
    const later = hashes.slice(r.transactionIndex + 1)
    check(later.length <= 64, 'EVENT_MISMATCH')
    const receipts = await Promise.all(later.map((hash) => client.getTransactionReceipt({ hash })))
    let next = recorded
    for (const [i, receipt] of receipts.entries()) {
      check(
        receipt.blockHash === r.blockHash &&
          receipt.transactionIndex === r.transactionIndex + 1 + i &&
          receipt.transactionHash === later[i],
        'EVENT_MISMATCH',
      )
      for (const log of receipt.logs) {
        if (!isAddressEqual(log.address, s.wallet)) continue
        check(
          !log.removed && log.transactionHash === later[i] && log.blockHash === r.blockHash,
          'EVENT_MISMATCH',
        )
        const event = decodeEventLog({ abi: walletAbi, data: log.data, topics: log.topics, strict: true })
        if (event.eventName === 'Withdrawn' || event.eventName === 'Funded') continue
        check(
          (event.eventName === 'Executed' || event.eventName === 'Collected') &&
            event.args.nonce === next,
          'EVENT_MISMATCH',
        )
        next++
      }
    }
    check(next === end, 'EVENT_MISMATCH')
  }
  return recorded
}

function verifyEvents(
  r: TransactionReceipt,
  p: DelegateIntent,
  plan: DelegatePlan,
  policySequence?: bigint,
): string | undefined {
  if (p.action === 'deploy') {
    check(r.logs.length === 0)
    return
  }
  const s = plan.state
  check(s)
  const wallet = s.wallet,
    caller = address(p.from),
    markets = plan.markets,
    nonce = amount(p.expectedNonce)
  let i = 0
  const delegated = (name: string, ...values: unknown[]) =>
    event(r.logs[i++], wallet, walletAbi, name, values)
  const market = (name: string, ...values: unknown[]) => event(r.logs[i++], markets, abi, name, values)
  let actual = plan.amountMicro
  if (p.action === 'configure') {
    delegated('Configured', p.policy.agent, policySequence, encodePolicy(p.policy, s.positions.length))
  } else if (p.action === 'rotate') {
    delegated('Rotated', s.policy?.agent, p.agent, policySequence)
  } else if (p.action === 'revoke') {
    delegated('Revoked', s.policy?.agent, policySequence)
  } else if (p.action === 'faucet') {
    const total = amount(actual)
    market('Transfer', zeroAddress, wallet, total)
    market('Faucet', wallet, total)
    delegated('Funded', total)
  } else if (p.action === 'withdraw') {
    const total = amount(actual)
    market('Transfer', wallet, s.owner, total)
    delegated('Withdrawn', s.owner, total)
  } else if (p.action === 'claim') {
    const id = BigInt(p.marketId),
      total = amount(actual)
    market('Claimed', id, wallet, total)
    market('Transfer', markets, wallet, total)
    delegated('Collected', caller, id, nonce, total)
  } else if ('side' in p) {
    const id = BigInt(p.marketId),
      buy = p.action === 'buy',
      yes = p.side === 'YES',
      shares = BigInt(p.shares)
    const first = r.logs[0]
    check(first)
    const recorded = decodeEventLog({ abi, data: first.data, topics: first.topics, strict: true })
    check(recorded.eventName === 'Traded')
    const total = recorded.args.amount,
      limit = amount(p.limitMicro),
      marketNonce = amount(s.marketNonce)
    check(total > 0n && total <= shares * dollar && (buy ? total <= limit : total >= limit))
    if (!isAddressEqual(caller, s.owner)) check(s.policy && total <= amount(s.policy.perTradeMicro))
    market('Traded', id, wallet, yes, buy, shares, total, marketNonce)
    market('Transfer', buy ? wallet : markets, buy ? markets : wallet, total)
    delegated('Executed', caller, id, nonce, yes, buy, shares, total, marketNonce)
    actual = String(total)
  }
  check(i > 0 && r.logs.length === i)
  return actual
}
function pending(): never {
  throw new ServiceError(
    'RECEIPT_PENDING',
    'Wait and look up this transaction hash again. Do not rebroadcast.',
    404,
  )
}
export async function verifyReceipt(
  reader: V3Reader,
  p: DelegateIntent,
  plan: DelegatePlan,
  expected: DelegateTx,
  hash: Hash,
): Promise<DelegateReceipt> {
  const { client, net, head } = reader
  const [tx, r] = await Promise.all([
    client.getTransaction({ hash }),
    client.getTransactionReceipt({ hash }),
  ]).catch((error: unknown) => {
    if (error instanceof TransactionNotFoundError || error instanceof TransactionReceiptNotFoundError)
      pending()
    throw error
  })
  if (r.blockNumber > head.number) pending()
  const reviewed = BigInt(plan.block.height)
  check(
    tx.chainId === net.chainId &&
      tx.hash === hash &&
      r.transactionHash === hash &&
      isAddressEqual(tx.from, expected.from) &&
      isAddressEqual(r.from, expected.from) &&
      (expected.to
        ? tx.to &&
          r.to &&
          !r.contractAddress &&
          isAddressEqual(tx.to, expected.to) &&
          isAddressEqual(r.to, expected.to)
        : !tx.to && !r.to) &&
      tx.input === expected.data &&
      tx.value === 0n &&
      !tx.authorizationList?.length &&
      tx.type !== 'eip7702' &&
      tx.blockNumber === r.blockNumber &&
      r.blockNumber > reviewed &&
      tx.blockHash === r.blockHash &&
      r.blockHash !== zeroHash &&
      tx.transactionIndex === r.transactionIndex &&
      r.gasUsed > 0n &&
      r.gasUsed <= tx.gas &&
      r.effectiveGasPrice >= 0n &&
      ['success', 'reverted'].includes(r.status),
    'RECEIPT_MISMATCH',
    'The transaction does not match this reviewed wallet operation.',
  )
  const [original, included] = await Promise.all([
    client.getBlock({ blockNumber: reviewed }),
    client.getBlock({ blockNumber: r.blockNumber }),
  ])
  check(
    original.number === reviewed &&
      original.hash === plan.block.hash &&
      original.timestamp === BigInt(plan.block.time) &&
      included.number === r.blockNumber &&
      included.hash === r.blockHash &&
      included.timestamp >= original.timestamp &&
      included.timestamp <= head.timestamp &&
      included.transactions[r.transactionIndex] === hash &&
      r.logs.every(
        (log, i) =>
          !log.removed &&
          log.transactionHash === hash &&
          log.transactionIndex === r.transactionIndex &&
          log.blockHash === r.blockHash &&
          log.blockNumber === r.blockNumber &&
          (i === 0 || r.logs[i - 1].logIndex < log.logIndex),
      ),
  )
  const result: DelegateReceipt = {
    slug: plan.slug,
    markets: net.address,
    chainId: net.chainId,
    from: expected.from,
    hash,
    action: p.action,
    inputHash: plan.inputHash,
    status: r.status === 'success' ? 'confirmed' : 'failed',
    inclusion: stamp(included),
    confirmations: String(head.number - included.number + 1n),
    gasPaidWei: String(r.gasUsed * r.effectiveGasPrice),
  }
  if (expected.to) result.wallet = expected.to
  if (r.status === 'reverted') {
    check(r.logs.length === 0)
    return result
  }
  if (p.action === 'deploy') {
    const created = getContractAddress({ from: expected.from, nonce: BigInt(tx.nonce) })
    check(
      r.contractAddress &&
        isAddressEqual(created, r.contractAddress) &&
        isAddressEqual(await walletOwner(reader, created, included.number), expected.from),
    )
    result.wallet = created
  } else {
    check(
      expected.to &&
        plan.state &&
        isAddressEqual(await walletOwner(reader, expected.to, included.number), plan.state.owner),
    )
    if ('side' in p) check(included.timestamp <= BigInt(plan.deadline))
  }
  const sequence = await policyNonce(reader, r, p, plan, included.transactions)
  const total = verifyEvents(r, p, plan, sequence)
  if (total !== undefined) result.amountMicro = total
  return result
}
