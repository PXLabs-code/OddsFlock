import { closeSync, fstatSync, readSync } from 'node:fs'
import {
  createClient,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { getTransactionCount, sendRawTransaction } from 'viem/actions'
import { abi } from '../../src/v3/contract'
import { verifyV3Intent } from '../../src/v3/intent'
import { reporterDelay } from '../../src/v3/oracle'
import { preflightV3, V3Reader } from '../../src/v3/reader'
import { checkReview } from '../../src/v3/settlement'
import type { V3Plan } from '../../src/v3/types'
import type { Control } from './control'
import type { RecordTx } from './journal'
import {
  check,
  checkSender,
  checkTargets,
  gasPolicy,
  jobKey,
  jobsFor,
  maxTotal,
  unix,
  type Job,
  type Target,
} from './policy'

export type Approval =
  | { action: 'settle'; proof: Hex; sourceMarketId: number; priceE8: string; proofHash: Hex }
  | { action: 'voidMarket' }

function transactionClient(target: Target) {
  return createClient({
    ccipRead: false,
    cacheTime: 0,
    transport: http(target.net.rpc, {
      timeout: 10000,
      retryCount: 0,
      maxResponseBodySize: 16384,
      methods: { include: ['eth_getTransactionCount', 'eth_sendRawTransaction'] },
      fetchOptions: {
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      },
    }),
  })
}
async function accountState(target: Target, address: Address) {
  const reader = await V3Reader.open(target.net)
  const client = transactionClient(target)
  const [code, balance, nonce, pending] = await Promise.all([
    reader.client.getCode({ address, blockNumber: reader.head.number }),
    reader.client.getBalance({ address, blockNumber: reader.head.number }),
    getTransactionCount(client, { address, blockTag: 'latest' }),
    getTransactionCount(client, { address, blockTag: 'pending' }),
  ])
  await reader.confirm()
  check(!code || code === '0x', 'UNSAFE_SIGNER')
  check(Number.isSafeInteger(nonce) && nonce >= 0 && pending === nonce, 'NONCE_PENDING')
  return { balance, nonce }
}

// The pipe carries one ephemeral, dedicated test EOA. No argv, dotenv, key
// file, stdin, prompt, or output field can contain the private key.
function readFd3(expected: string | undefined) {
  check(expected && isAddress(expected), 'EXPECTED_ADDRESS_REQUIRED')
  const buf = Buffer.alloc(69)
  try {
    const stat = fstatSync(3)
    check(stat.isFIFO() || stat.isSocket(), 'REQUIRE_PRIVATE_PIPE')
    let n = 0
    while (n < buf.length) {
      const size = readSync(3, buf, n, buf.length - n, null)
      if (!size) break
      n += size
    }
    const text = buf.toString('utf8', 0, n)
    check(/^0x[0-9a-fA-F]{64}(?:\r?\n)?$/.test(text), 'INVALID_TEST_ACCOUNT')
    const account = privateKeyToAccount(text.trim() as Hex)
    check(isAddressEqual(account.address, getAddress(expected)), 'WRONG_TEST_ACCOUNT')
    return account
  } finally {
    buf.fill(0)
    closeSync(3)
  }
}

async function oneDrip(targets: readonly Target[], address: Address, ctl: Control) {
  const target = targets[0]
  check(target.net.chainId === 84538453, 'UNSUPPORTED_ENDPOINT')
  const { balance, nonce } = await accountState(target, address)
  check(balance === 0n && nonce === 0, 'NONEMPTY_DISPOSABLE_ACCOUNT')
  ctl.guard()
  ctl.journal.markFaucet(jobsFor(targets), address)
  ctl.emit('faucet_reserved', { address })
  ctl.guard()
  let ok = false
  try {
    const res = await fetch('https://api.vibes.base.org/api/vibenet/faucet/drip', {
      method: 'POST',
      body: JSON.stringify({ address }),
      headers: { 'content-type': 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: AbortSignal.any([AbortSignal.timeout(25000), ctl.signal]),
    })
    ok = res.ok
    await res.body?.cancel()
  } catch {
    /* No POST retry, including when the response was lost. */
  }
  if (!ok) ctl.alert('FAUCET_RESPONSE_UNCERTAIN')
}

export function createAccount(
  targets: readonly Target[],
  allowVoid: boolean,
  ctl: Control,
  source: 'ephemeral' | 'fd3' | { localFund: (address: Address) => Promise<void> },
) {
  checkTargets(targets)
  const local = targets[0].net.chainId === 31337
  check(local === (typeof source === 'object'), 'UNSUPPORTED_ACCOUNT_SOURCE')
  const account =
    source === 'fd3'
      ? readFd3(process.env.PX_V31_KEEPER_ADDRESS)
      : privateKeyToAccount(generatePrivateKey())
  const address = account.address
  checkSender(targets, address)
  const scope = new Set(jobsFor(targets).map(jobKey))
  let funded = false
  let requested = false
  let nextNonce: number | undefined
  ctl.emit('keeper_account', { address, chainId: targets[0].net.chainId })
  async function ready() {
    if (funded) return
    ctl.guard()
    if (!requested) {
      if (source === 'ephemeral') {
        // The reservation precedes the request; an ambiguous failure leaves
        // that scope blocked from any further faucet call.
        await oneDrip(targets, address, ctl)
      } else if (typeof source === 'object') await source.localFund(address)
      requested = true
    }
    for (const delay of source === 'ephemeral' ? [1, 2, 4, 8, 15] : [0]) {
      if (delay) await ctl.pause(delay * 1000)
      const { balance, nonce } = await accountState(targets[0], address)
      if (source === 'ephemeral' && balance < maxTotal) continue
      check(balance > 0n && (source === 'fd3' || nonce === 0), 'GAS_REQUIRED')
      nextNonce = nonce
      funded = true
      ctl.emit('account_checked', { address, balanceWei: String(balance), nonce })
      return
    }
    check(false, 'FAUCET_NOT_CONFIRMED')
  }

  async function submit({ target, id }: Job, approval: Approval, plan: V3Plan) {
    const job = { target, id }
    check(funded && targets.includes(target) && scope.has(jobKey(job)), 'UNAPPROVED_TARGET')
    checkTargets(targets)
    check(!ctl.journal.pending() && !ctl.journal.find(job), 'DUPLICATE_ATTEMPT')
    check(
      approval.action === 'settle' || (allowVoid && approval.action === 'voidMarket'),
      'ACTION_NOT_ALLOWED',
    )
    const settling = approval.action === 'settle'
    if (settling)
      check(
        approval.proof === '0x'
          ? approval.sourceMarketId > 0
          : approval.sourceMarketId === 0 && /^0x[0-9a-fA-F]{384}$/.test(approval.proof),
        'INVALID_PROOF',
      )
    const intent = settling
      ? { action: 'settle' as const, from: address, marketId: id, proof: approval.proof }
      : { action: 'voidMarket' as const, from: address, marketId: id }
    const { net } = target
    const data = settling
      ? encodeFunctionData({ abi, functionName: 'settle', args: [BigInt(id), approval.proof] })
      : encodeFunctionData({ abi, functionName: 'voidMarket', args: [BigInt(id)] })
    const tx = verifyV3Intent(intent, plan, net)
    check(
      tx.data === data &&
        tx.from === address &&
        tx.to === net.address &&
        tx.value === '0x0' &&
        tx.chainId === net.chainId &&
        plan.inputHash === keccak256(data),
      'UNEXPECTED_CALL',
    )
    const policy = gasPolicy(BigInt(plan.gasUnits), BigInt(plan.gasPriceWei))
    const [review, { balance, nonce }] = await Promise.all([
      preflightV3(intent, plan, net),
      accountState(target, address),
    ])
    check(
      review.market &&
        review.market.marketId === id &&
        review.market.status === 'closed' &&
        review.transaction.data === data,
      'EVIDENCE_CHANGED',
    )
    if (settling) {
      checkReview(intent, review.market, approval, plan.simulationResult)
      check(
        approval.sourceMarketId || plan.block.time >= review.market.candleEndsAt + reporterDelay,
        'NOT_READY',
      )
      ctl.journal.requirePinned(
        target,
        review.market.asset,
        review.market.closesAt,
        approval.priceE8,
        approval.proofHash,
      )
    } else
      check(
        !review.market.sourceMarketId &&
          plan.block.time >= review.market.submitBefore &&
          plan.simulationResult === '3',
        'NOT_VOIDABLE',
      )
    check(nextNonce === nonce, 'NONCE_CHANGED')
    check(
      policy.reserved <= balance && policy.reserved + ctl.journal.spent(address) <= maxTotal,
      'BUDGET_EXCEEDED',
    )
    const { gas, maxFeePerGas, maxPriorityFeePerGas } = policy
    const envelope = {
      type: 'eip1559' as const,
      chainId: net.chainId,
      nonce,
      to: net.address,
      value: 0n,
      data,
      gas,
      maxFeePerGas,
      maxPriorityFeePerGas,
    }
    ctl.guard()
    check(net.chainId === 31337 || plan.deadline > unix() + 5, 'STALE_QUOTE')
    const raw = await account.signTransaction(envelope)
    check(raw.startsWith('0x02'), 'ENVELOPE_MISMATCH')
    const signed = parseTransaction(raw)
    check(
      signed.type === 'eip1559' &&
        signed.chainId === net.chainId &&
        signed.nonce === nonce &&
        signed.to &&
        isAddressEqual(signed.to, net.address) &&
        (signed.value ?? 0n) === 0n &&
        signed.gas === gas &&
        signed.maxFeePerGas === maxFeePerGas &&
        signed.maxPriorityFeePerGas === maxPriorityFeePerGas &&
        !signed.accessList?.length &&
        signed.data === data &&
        isAddressEqual(
          await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` }),
          address,
        ),
      'ENVELOPE_MISMATCH',
    )
    const hash = keccak256(raw)
    const record: RecordTx = {
      job: jobKey(job),
      hash,
      sender: address,
      nonce,
      inputHash: keccak256(data),
      action: intent.action,
      result: settling ? (plan.simulationResult === '1' ? 'YES' : 'NO') : 'VOID',
      sourceMarketId: settling ? approval.sourceMarketId || id : 0,
      priceE8: settling ? approval.priceE8 : '0',
      proofHash: settling ? approval.proofHash : zeroHash,
      gas: String(gas),
      maxFeePerGas: String(maxFeePerGas),
      maxPriorityFeePerGas: String(maxPriorityFeePerGas),
      plannedBlock: plan.block.height,
    }
    ctl.guard()
    ctl.journal.reserve(record)
    ctl.emit('reserved', { ...record })
    ctl.guard()
    nextNonce = nonce + 1
    let acknowledged = false
    try {
      acknowledged =
        (await sendRawTransaction(transactionClient(target), { serializedTransaction: raw })) === hash
    } catch {
      /* The original hash is authoritative, including for RPC timeouts. */
    }
    if (!acknowledged) ctl.alert('BROADCAST_UNCERTAIN', job)
    return record
  }
  return Object.freeze({ address, ready, submit })
}
