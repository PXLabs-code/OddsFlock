// Read-only attestation. No wallet or endpoint arguments, and no faucet calls.
import assert from 'node:assert/strict'
import {
  createPublicClient,
  http,
  getContractAddress,
  isAddressEqual,
  keccak256,
  encodeFunctionData,
} from 'viem'
import { pathToFileURL } from 'node:url'
import { AgentReader } from '../src/agents/markets'
import { vibenet } from '../src/eth/deployment'
import { abi, bytecode, runtimeHash } from '../src/eth/contract'
import { UNIT, SEED } from '../src/eth/pricing'
import { networks } from '../src/web3/networks'
import { verifyIntent } from '../packages/agent-client'

export async function verifyDeployment(args: string[] = []) {
  assert.equal(args.length, 0)
  const { address, chain, block, transaction, rounds } = vibenet
  const rpc = networks[chain].rpc
  assert.equal(rpc, 'https://rpc.vibes.base.org')
  assert.equal(chain, 84538453)
  assert.equal(rounds.length, 3)
  const c = createPublicClient({
    cacheTime: 0,
    ccipRead: false,
    transport: http(rpc, { fetchOptions: { redirect: 'error' }, retryCount: 1, timeout: 12000 }),
  })
  assert.equal(await c.getChainId(), chain)
  const [tx, r, h] = await Promise.all([
    c.getTransaction({ hash: transaction }),
    c.getTransactionReceipt({ hash: transaction }),
    c.getBlock({ blockNumber: block }),
  ])
  assert(
    tx.hash === transaction &&
      tx.input === bytecode &&
      !tx.to &&
      tx.chainId === chain &&
      tx.value === 0n &&
      tx.blockNumber === block,
  )
  assert(
    r.status === 'success' &&
      r.blockNumber === block &&
      h.hash === r.blockHash &&
      h.hash === tx.blockHash &&
      h.transactions[r.transactionIndex] === transaction,
  )
  assert(
    r.transactionHash === transaction &&
      tx.from === r.from &&
      isAddressEqual(getContractAddress({ from: tx.from, nonce: BigInt(tx.nonce) }), address),
  )
  assert(r.contractAddress && isAddressEqual(r.contractAddress, address))
  const code = await c.getCode({ address, blockNumber: block })
  assert(code && keccak256(code) === runtimeHash)
  const openings = []
  for (const [i, hash] of rounds.entries()) {
    const reader = await AgentReader.open()
    const kind = BigInt(i + 1)
    const receipt = await reader.receipt({ hash })
    assert(
      receipt.status === 'confirmed' &&
        receipt.action === 'openRound' &&
        receipt.marketId === i + 1 &&
        receipt.valueWei === String(SEED),
    )
    assert.equal(
      receipt.inputHash,
      keccak256(encodeFunctionData({ abi, functionName: 'openRound', args: [kind] })),
    )
    assert(isAddressEqual(receipt.from, r.from))
    const round = await c.readContract({
      address,
      abi,
      functionName: 'market',
      args: [kind],
      blockNumber: BigInt(receipt.inclusion.height),
    })
    assert(
      isAddressEqual(round.liquidityProvider, tx.from) && round.kind === kind && round.collateral >= SEED,
    )
    openings.push({
      id: i + 1,
      wei: receipt.valueWei,
      hash,
      block: receipt.inclusion.height,
      blockHash: receipt.inclusion.hash,
      time: receipt.inclusion.time,
      closesAt: new Date(Number(round.closesAt) * 1000).toISOString(),
    })
  }
  const head = await c.getBlock()
  const opts = { address, abi, blockNumber: head.number } as const
  const [total, balance, unit, seed] = await Promise.all([
    c.readContract({ ...opts, functionName: 'totalCollateral' }),
    c.getBalance({ address, blockNumber: head.number }),
    c.readContract({ ...opts, functionName: 'UNIT' }),
    c.readContract({ ...opts, functionName: 'SEED' }),
  ])
  assert(unit === UNIT && seed === SEED && balance >= total)
  const reader = await AgentReader.open()
  const feed = await reader.markets({})
  const active = feed.markets.find((m) => m.status === 'open')
  let sample
  if (active) {
    const order = { marketId: active.marketId, shares: 100, side: 'YES', action: 'buy' } as const
    const quote = await reader.quote(order)
    const portfolio = await reader.portfolio({ from: tx.from, marketId: active.marketId })
    const input = {
      ...order,
      from: tx.from,
      expectedWei: quote.amountWei,
      limitWei: quote.amountWei,
      expectedNonce: portfolio.nonce,
    }
    if (BigInt(portfolio.balanceWei) >= BigInt(quote.amountWei)) {
      const result = await reader.prepare(input)
      assert.deepEqual(verifyIntent(input, result), result.transaction)
      sample = {
        mode: 'eth_call only',
        shares: order.shares,
        side: order.side,
        marketId: order.marketId,
        amountWei: quote.amountWei,
        broadcast: result.broadcast,
      }
    }
  }
  return {
    mode: 'read-only',
    chain,
    address,
    runtimeHash,
    block,
    transaction,
    blockHash: h.hash,
    provider: tx.from,
    openings,
    verifiedAt: head.number,
    collateralWei: total,
    balanceWei: balance,
    sample,
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  verifyDeployment(process.argv.slice(2))
    .then((a) => console.log(JSON.stringify(a, (_, v) => (typeof v === 'bigint' ? String(v) : v), 2)))
    .catch((e) => {
      console.error(
        e.name,
        e.message?.slice(0, 280),
        String(e.stack)
          .split('\n')
          .filter((s: string) => s.includes('/scripts/verify-eth') || s.includes('/src/agents'))
          .slice(0, 3),
      )
      process.exitCode = 1
    })
