import assert from 'node:assert/strict'
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  http,
  keccak256,
  zeroAddress,
  type Hash,
} from 'viem'
import { client, confirmed, network } from '../v31-launch/network'
import { fastAbi, oracleAbi } from '../v32-contracts/artifacts'
import type { BalanceSheet, FastReport, FastReceipt } from '../../src/v32/model'
import { checkEvents } from './events'
import {
  bankroll,
  ownerMint,
  expectedBalance,
  nextCall,
  record,
  viaAgent,
  walletNonce,
  type Call,
} from './plan'
import { pendingFor, safeRead, type Pending } from './safety'

const reader = createPublicClient({
  ccipRead: false,
  cacheTime: 0,
  transport: http('https://rpc.vibes.base.org', {
    batch: { batchSize: 6, wait: 10 },
    retryCount: 0,
    timeout: 15500,
    fetchOptions: {
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    },
  }),
})

export async function assertIdentity(r: FastReport, blockNumber: bigint, onlyOracle = false) {
  const oracle = { address: r.oracle, abi: oracleAbi, blockNumber } as const
  const market = { address: r.market, abi: fastAbi, blockNumber } as const
  const [id, code, signer, chain] = await Promise.all([
    reader.getChainId(),
    reader.getCode({ address: r.oracle, blockNumber }),
    reader.readContract({ ...oracle, functionName: 'signer' }),
    reader.readContract({ ...oracle, functionName: 'network' }),
  ])
  assert.equal(id, 84538453)
  assert(code && keccak256(code) === r.oracleCodeHash && signer === r.signer && chain === 84538453n)
  if (onlyOracle) return
  const [bytecode, operator, link, marketChain, paused] = await Promise.all([
    reader.getCode({ address: r.market, blockNumber }),
    reader.readContract({ ...market, functionName: 'operator' }),
    reader.readContract({ ...market, functionName: 'oracle' }),
    reader.readContract({ ...market, functionName: 'network' }),
    reader.readContract({ ...market, functionName: 'paused' }),
  ])
  assert(
    bytecode &&
      keccak256(bytecode) === r.marketCodeHash &&
      operator === r.operator &&
      link === r.oracle &&
      marketChain === chain &&
      !paused,
  )
}

export async function inspectPending(r: FastReport, p: Pending) {
  const call = nextCall(r)
  assert.deepEqual(p, pendingFor(call, p.hash))
  const result = await confirmed(call.kind, p.hash, p.from, p.nonce, call.to, call.data)
  const tx: FastReceipt = { ...result, kind: call.kind, round: call.round }
  const rec = await client.getTransactionReceipt({ hash: tx.hash })
  assert.equal(rec.blockHash, tx.blockHash)
  assert.equal(rec.status, 'success')
  assert.equal(String(rec.gasUsed), tx.gasUsed)
  // Use a separate projection until all checks pass so read retries are idempotent.
  const updated = structuredClone(r)
  record(updated, tx)
  checkEvents(updated, tx, rec.logs)
  if (tx.kind === 'oracle' || tx.kind === 'deploy')
    await assertIdentity(updated, rec.blockNumber, tx.kind === 'oracle')
  return updated
}

export async function checkBalance(
  r: FastReport,
  block: bigint,
  hash: Hash,
  final: boolean,
): Promise<BalanceSheet> {
  const common = { address: r.market, abi: fastAbi, blockNumber: block } as const
  const [supply, liquidity, collateral, balances, owner, nonce, policy, current] = await Promise.all([
    reader.readContract({ ...common, functionName: 'totalSupply' }),
    reader.readContract({ ...common, functionName: 'liquidity' }),
    reader.readContract({ ...common, functionName: 'collateral' }),
    reader.readContract({ ...common, functionName: 'totalBalances' }),
    reader.readContract({ ...common, functionName: 'balanceOf', args: [r.operator] }),
    reader.readContract({ ...common, functionName: 'nonces', args: [r.operator] }),
    reader.readContract({ ...common, functionName: 'agents', args: [r.operator] }),
    reader.readContract({ ...common, functionName: 'currentRound' }),
  ])
  const delta = supply - liquidity - collateral - balances
  const revoked = policy[0] === zeroAddress && policy[1] === 0n && policy[2] === 0n
  assert(
    supply === bankroll + ownerMint && delta === 0n && owner === balances && owner === expectedBalance(r),
  )
  const end = r.receipts.at(-1)!
  assert(end.kind === 'claim' || end.kind === 'revoke')
  assert.equal(BigInt(end.round), current)
  assert.equal(collateral, 0n)
  assert.equal(nonce, 3n * current + (final ? 1n : 0n))
  if (final) assert(revoked && current === 3n)
  else assert(policy[0] === r.agent && policy[1] === current && policy[2] === 0n)
  const active = r.rounds.slice(0, Number(current))
  for (const row of active) {
    const n = BigInt(row.round)
    const [terms, paid] = await Promise.all([
      reader.readContract({ ...common, functionName: 'rounds', args: [n] }),
      reader.readContract({ ...common, functionName: 'claimed', args: [n] }),
    ])
    assert(row.proof && row.btcAnchorE8 && row.ethAnchorE8 && row.resultYesMask != null && paid)
    assert.deepEqual(terms, [
      BigInt(row.closesAt),
      BigInt(row.btcAnchorE8),
      BigInt(row.ethAnchorE8),
      BigInt(row.proof[0].priceE8),
      BigInt(row.proof[1].priceE8),
      BigInt(row.resultYesMask),
      2n,
    ])
    for (let i = 0; i < 10; i += 5) {
      const positions = await Promise.all(
        Array.from({ length: 5 }, (_, k) =>
          reader.readContract({
            ...common,
            functionName: 'position',
            args: [r.operator, n, BigInt(i + k)],
          }),
        ),
      )
      for (const p of positions) assert.deepEqual(p, [0n, 0n])
    }
  }
  const after = await reader.getBlock({ blockNumber: block })
  assert.equal(after.hash, hash)
  return {
    block: String(block),
    blockHash: hash,
    time: Number(after.timestamp),
    supplyMicro: String(supply),
    liquidityMicro: String(liquidity),
    collateralMicro: String(collateral),
    balancesMicro: String(balances),
    ownerMicro: String(owner),
    deltaMicro: String(delta),
    nonce: Number(nonce),
    revoked,
  }
}

// A negative check succeeds only for the precise contract revert. A timeout,
// a stale block, a different exception or malformed response never counts.
export async function denial(r: FastReport, round: number, at: bigint, kind: 'grant' | 'buy') {
  const unapproved = kind === 'grant'
  const expected = unapproved ? 'Access' : 'Cap'
  try {
    await client.simulateContract({
      address: r.market,
      abi: fastAbi,
      account: r.agent,
      functionName: 'trade',
      blockNumber: at,
      args: [
        r.operator,
        BigInt(round),
        1n,
        1n,
        true,
        1n,
        walletNonce(round, unapproved ? 'grant' : 'sell'),
      ],
    })
  } catch (e) {
    const cause =
      e instanceof BaseError ? e.walk((err) => err instanceof ContractFunctionRevertedError) : null
    if (cause instanceof ContractFunctionRevertedError && cause.data?.errorName === expected) return
    throw e
  }
  throw Error('Unexpected authorization')
}
export async function beforeGrant(r: FastReport, call: Call) {
  if (call.kind !== 'grant' && call.kind !== 'sell') return
  const at = BigInt(r.receipts.at(-1)!.block)
  await safeRead('authority check', () =>
    denial(r, call.round, at, call.kind === 'grant' ? 'grant' : 'buy'),
  )
  r.checks.blockedUnauthorized++
}

export async function checkForExtraTransactions(r: FastReport) {
  const last = r.receipts.at(-1)!
  const [head, block, ownerNonce, agentNonce] = await Promise.all([
    network(),
    reader.getBlock({ blockNumber: BigInt(last.block) }),
    reader.getTransactionCount({ address: r.operator, blockNumber: BigInt(last.block) }),
    reader.getTransactionCount({ address: r.agent, blockNumber: BigInt(last.block) }),
  ])
  assert(head.number >= BigInt(last.block) + 2n && block.hash === last.blockHash)
  assert.equal(ownerNonce, r.receipts.filter((tx) => !viaAgent(tx.kind)).length)
  assert.equal(agentNonce, r.receipts.filter((tx) => viaAgent(tx.kind)).length)
}
