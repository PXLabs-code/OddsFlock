// Read-only verifiers. The caller supplies a connected viem public client,
// exact expected addresses and the release manifest. No network is selected here.
import assert from 'node:assert/strict'
import { isAddressEqual, keccak256, type Address, type Hash, type PublicClient } from 'viem'
import { abi, oracleAbi, oracleRuntimeHash, runtimeHash } from '../../src/v3/contract'
import { release } from '../../src/v3/release'
import { factoryAbi, factoryRuntimeHash, walletAbi, walletRuntimeHash } from '../../src/v31/contracts'
import { termsHash, type Definition, type Period } from '../../src/v31/contracts/calls'

type Reader = Pick<PublicClient, 'getCode' | 'getChainId' | 'getBlock' | 'readContract'>
type Binding = { oracle: Address; signer: Address }

async function code(client: Reader, address: Address, hash: Hash, blockNumber: bigint) {
  const bytecode = await client.getCode({ address, blockNumber })
  assert(bytecode && keccak256(bytecode) === hash, 'Unexpected deployed runtime')
}

async function binding(client: Reader, expected: Binding) {
  const [chainId, block] = await Promise.all([
    client.getChainId(),
    client.getBlock({ blockTag: 'latest' }),
  ])
  assert(chainId === 31337 || chainId === 84538453)
  if (chainId === 84538453) {
    assert(isAddressEqual(release.oracle, expected.oracle))
    assert(isAddressEqual(release.signer, expected.signer))
  }
  const at = { blockNumber: block.number }
  await code(client, expected.oracle, oracleRuntimeHash, block.number)
  const reporter = await client.readContract({
    ...at,
    address: expected.oracle,
    abi: oracleAbi,
    functionName: 'signer',
  })
  assert(isAddressEqual(expected.signer, reporter))
  async function confirm() {
    const check = await client.getBlock(at)
    assert.equal(check.hash, block.hash, 'Block changed during verification')
  }
  return { at, chainId, confirm }
}

export async function verifyFactory(
  client: Reader,
  address: Address,
  expected: Binding & { publisher: Address },
) {
  const { at, chainId, confirm } = await binding(client, expected)
  await code(client, address, factoryRuntimeHash, at.blockNumber)
  const base = { address, abi: factoryAbi, ...at }
  const [network, publisher, oracle, signer, until, count] = await Promise.all([
    client.readContract({ ...base, functionName: 'network' }),
    client.readContract({ ...base, functionName: 'publisher' }),
    client.readContract({ ...base, functionName: 'oracle' }),
    client.readContract({ ...base, functionName: 'signer' }),
    client.readContract({ ...base, functionName: 'publisherUntil' }),
    client.readContract({ ...base, functionName: 'batchCount' }),
  ])
  assert(network === BigInt(chainId) && isAddressEqual(publisher, expected.publisher))
  assert(isAddressEqual(oracle, expected.oracle) && isAddressEqual(signer, expected.signer))
  await confirm()
  return { ...at, publisherUntil: until, batchCount: count }
}

async function verifyMarkets(client: Reader, markets: Address, expected: Binding, blockNumber: bigint) {
  await code(client, markets, runtimeHash, blockNumber)
  const base = { address: markets, abi, blockNumber }
  const [oracle, hash] = await Promise.all([
    client.readContract({ ...base, functionName: 'oracle' }),
    client.readContract({ ...base, functionName: 'oracleCodeHash' }),
  ])
  assert(isAddressEqual(oracle, expected.oracle) && hash === oracleRuntimeHash)
}

export async function verifyWallet(
  client: Reader,
  address: Address,
  expected: Binding & { owner: Address; markets: Address },
) {
  const { at, chainId, confirm } = await binding(client, expected)
  await code(client, address, walletRuntimeHash, at.blockNumber)
  await verifyMarkets(client, expected.markets, expected, at.blockNumber)
  const base = { address, abi: walletAbi, ...at }
  const [network, owner, markets, oracle, signer, policy, nonce] = await Promise.all([
    client.readContract({ ...base, functionName: 'network' }),
    client.readContract({ ...base, functionName: 'owner' }),
    client.readContract({ ...base, functionName: 'markets' }),
    client.readContract({ ...base, functionName: 'oracle' }),
    client.readContract({ ...base, functionName: 'signer' }),
    client.readContract({ ...base, functionName: 'policy' }),
    client.readContract({ ...base, functionName: 'nonce' }),
  ])
  assert(
    network === BigInt(chainId) &&
      isAddressEqual(owner, expected.owner) &&
      isAddressEqual(markets, expected.markets),
  )
  assert(isAddressEqual(oracle, expected.oracle) && isAddressEqual(signer, expected.signer))
  await confirm()
  return { ...at, policy, nonce }
}

export async function verifyBatch(
  client: Reader,
  factory: Address,
  id: bigint,
  expected: Binding & {
    period: Period
    definitions: readonly Definition[]
    automatic: boolean
    markets: Address
  },
) {
  const { at, chainId, confirm } = await binding(client, expected)
  await code(client, factory, factoryRuntimeHash, at.blockNumber)
  const base = { address: factory, abi: factoryAbi, ...at }
  const [batch, index, network, oracle, signer] = await Promise.all([
    client.readContract({ ...base, functionName: 'batch', args: [id] }),
    client.readContract({ ...base, functionName: 'batchId', args: [expected.markets] }),
    client.readContract({ ...base, functionName: 'network' }),
    client.readContract({ ...base, functionName: 'oracle' }),
    client.readContract({ ...base, functionName: 'signer' }),
  ])
  assert(
    network === BigInt(chainId) &&
      isAddressEqual(oracle, expected.oracle) &&
      isAddressEqual(signer, expected.signer),
  )
  assert(isAddressEqual(batch.markets, expected.markets) && index === id)
  assert.equal(batch.termsHash, termsHash(expected.definitions))
  assert.equal(batch.count, expected.definitions.length)
  assert.equal(batch.period, expected.period)
  assert.equal(batch.automatic, expected.automatic)
  const address = batch.markets
  await verifyMarkets(client, address, expected, at.blockNumber)
  const count = await client.readContract({ ...at, address, abi, functionName: 'marketCount' })
  assert.equal(count, BigInt(batch.count))
  for (let i = 0; i < batch.count; i += 8) {
    const page = await client.readContract({
      ...at,
      address,
      abi,
      functionName: 'marketsPage',
      args: [BigInt(i), 8n],
    })
    assert.equal(page.length, Math.min(8, batch.count - i))
    for (const [offset, m] of page.entries()) {
      const row = expected.definitions[i + offset]
      assert(row.asset === m.asset && row.target === m.target && row.closesAt === m.closesAt)
    }
  }
  await confirm()
  return { ...batch, ...at }
}
