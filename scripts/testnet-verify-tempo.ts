// Independent read-only acceptance check. Coordinates come from the release, never from CLI input.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import {
  createPublicClient,
  encodeFunctionData,
  getContractAddress,
  http,
  isAddressEqual,
  keccak256,
  parseEventLogs,
} from 'viem'
import { tempoModerato } from 'viem/chains'
import { abi, bytecode, runtimeHash } from '../src/web3/contract.ts'
import { moderato, preset } from '../src/web3/deployment.ts'
import { networks } from '../src/web3/networks.ts'

const iso = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString()

export async function verifyTempo(args: string[] = []) {
  assert.equal(args.length, 0, 'No overrides accepted')
  const { address, chain: chainId, rounds, transaction } = moderato
  const endpoint = networks[chainId].rpc
  assert(
    tempoModerato.testnet &&
      chainId === tempoModerato.id &&
      endpoint === tempoModerato.rpcUrls.default.http[0],
  )
  assert.equal(preset[chainId], address)
  assert.equal(rounds.length, 3)

  const c = createPublicClient({
    transport: http(endpoint, { fetchOptions: { redirect: 'error' }, retryCount: 1, timeout: 15_000 }),
  })
  assert.equal(await c.getChainId(), chainId, 'Unexpected chain ID')
  const head = await c.getBlock()
  const shared = { address, abi, blockNumber: head.number } as const
  const code = await c.getCode({ address, blockNumber: head.number })
  assert(code && keccak256(code) === runtimeHash, 'Unrecognized runtime')
  const owner = await c.readContract({ ...shared, functionName: 'owner' })
  const actions = []
  for (const [index, hash] of [transaction, ...rounds].entries()) {
    const [tx, r] = await Promise.all([c.getTransaction({ hash }), c.getTransactionReceipt({ hash })])
    assert.equal(tx.hash, hash)
    assert.equal(tx.chainId, chainId)
    assert.equal(tx.value, 0n)
    assert.equal(r.transactionHash, hash)
    assert.equal(r.status, 'success')
    assert.equal(tx.blockNumber, r.blockNumber)
    assert.equal(tx.blockHash, r.blockHash)
    assert(
      r.blockNumber <= head.number && isAddressEqual(tx.from, owner) && isAddressEqual(r.from, owner),
    )
    const block = await c.getBlock({ blockNumber: r.blockNumber })
    assert.equal(block.hash, r.blockHash)
    assert(block.transactions.includes(hash))
    const record = {
      hash,
      block: r.blockNumber,
      blockHash: r.blockHash,
      time: iso(block.timestamp),
      gas: r.gasUsed,
    }
    if (!index) {
      assert(!tx.to && !r.to && r.contractAddress && isAddressEqual(r.contractAddress, address))
      assert(isAddressEqual(getContractAddress({ from: owner, nonce: BigInt(tx.nonce) }), address))
      assert.equal(moderato.block, r.blockNumber)
      assert(tx.input === bytecode, 'Creation code differs from the release')
      actions.push({ ...record, method: 'deploy' })
      continue
    }
    const kind = BigInt(index)
    assert(tx.to && r.to && isAddressEqual(tx.to, address) && isAddressEqual(r.to, address))
    assert.equal(tx.input, encodeFunctionData({ abi, functionName: 'openRound', args: [kind] }))
    const logs = r.logs.filter((l) => isAddressEqual(l.address, address))
    const opened = parseEventLogs({ logs, abi, eventName: 'RoundOpened', strict: true })
    const created = parseEventLogs({ logs, abi, eventName: 'MarketCreated', strict: true })
    assert.equal(opened.length, 1)
    assert.equal(created.length, 1)
    const { id, target } = opened[0].args
    const { closesAt, yesBps } = created[0].args
    assert.equal(opened[0].args.kind, kind)
    assert.equal(created[0].args.id, id)
    assert.equal(yesBps, 5000n)
    assert.equal(target, [100_000n, 5n, 500n][index - 1])
    assert.equal(closesAt, block.timestamp + [1n, 3n, 7n][index - 1] * 86400n)
    // A later round is legitimate. Read the immutable opening ID from the receipt, not the current round.
    const m = await c.readContract({ ...shared, functionName: 'market', args: [id] })
    assert.equal(m.kind, kind)
    assert.equal(m.target, target)
    assert.equal(m.closesAt, closesAt)
    actions.push({ ...record, method: 'openRound', kind, id, target, closesAt: iso(closesAt) })
  }
  return { mode: 'read-only', chainId, address, owner, runtimeHash, checkedAtBlock: head.number, actions }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  verifyTempo(process.argv.slice(2))
    .then((v) => console.log(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2)))
    .catch((e: unknown) => {
      console.error(e instanceof Error ? e.message.slice(0, 200) : 'Tempo verification failed')
      process.exitCode = 1
    })
}
