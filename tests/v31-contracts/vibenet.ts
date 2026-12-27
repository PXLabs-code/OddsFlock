// Exercise the public address and signer pins on an isolated, unforked Anvil.
// The only sender is a random impersonated address: no transaction signature
// that could be submitted to Vibenet is ever produced by this test.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import {
  encodeDeployData,
  getAddress,
  getContract,
  keccak256,
  numberToHex,
  stringToHex,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { abi, oracleAbi, oracleRuntimeHash, runtimeHash } from '../../src/v3/contract'
import { release } from '../../src/v3/release'
import { catalogue } from '../../src/v3/catalogue'
import { oracleBytecode, bytecode } from '../../scripts/v3-bytecode'
import { factoryAbi } from '../../src/v31/contracts'
import {
  deployFactoryData,
  deployWalletData,
  createBatchData,
  listingKey,
  nextTerms,
} from '../../scripts/v31-contracts/deploy'
import { verifyFactory, verifyWallet, verifyBatch } from '../../scripts/v31-contracts/verify'
import { spawnChain, assertLocal, localOnly } from '../v3-harness/anvil'

test('Local Vibenet replica checks pinned V3 terms and actual issuance at 6M block gas', async (t) => {
  const chain = await spawnChain(Math.min(...catalogue.map((m) => m.closesAt)) - 3600)
  t.after(() => chain.stop())
  const { client } = chain
  await assertLocal(client)
  const owner = getAddress('0x' + randomBytes(20).toString('hex'))
  const { oracle, signer, address: legacy } = release
  await chain.fund(owner)
  await client.impersonateAccount({ address: owner })
  const setChain = (id: number) => client.transport.request({ method: 'anvil_setChainId', params: [id] })
  await setChain(84538453)
  let cap = 15_000_000n

  async function send(data: Hex, to?: Address, ok = true) {
    localOnly(client.chain.rpcUrls.default.http[0])
    assert.equal(await client.getChainId(), 84538453)
    const hash = await client.request<{
      Method: 'eth_sendTransaction'
      Parameters: [{ from: Address; to?: Address; data: Hex; value: Hex; gas: Hex }]
      ReturnType: Hash
    }>({
      method: 'eth_sendTransaction',
      params: [{ from: owner, to, data, value: '0x0', gas: numberToHex(cap) }],
    })
    const receipt = await client.waitForTransactionReceipt({
      hash,
      timeout: 5000,
      checkReplacement: false,
    })
    assert.equal(receipt.status, ok ? 'success' : 'reverted')
    return receipt
  }
  async function install(to: Address, init: Hex, expected: Hash) {
    assert.equal(await client.getCode({ address: to }), undefined)
    await client.setCode({ address: to, bytecode: init })
    const { data: runtime } = await client.call({ account: owner, to, gas: 15_000_000n, data: '0x' })
    assert(runtime && keccak256(runtime) === expected)
    await send('0x', to)
    await client.setCode({ address: to, bytecode: runtime })
  }

  const oracleInit = encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] })
  await install(oracle, oracleInit, oracleRuntimeHash)
  const original = catalogue.map((row) => ({
    asset: stringToHex(row.asset, { size: 32 }),
    target: BigInt(row.targetE8),
    closesAt: BigInt(row.closesAt),
  }))
  await install(
    legacy,
    encodeDeployData({ abi, bytecode, args: [oracle, oracleRuntimeHash, original] }),
    runtimeHash,
  )
  cap = 6_000_000n
  await client.setBlockGasLimit({ gasLimit: cap })
  await client.mine({ blocks: 1 })
  assert.equal((await client.getBlock()).gasLimit, cap)
  const rogue = (await send(oracleInit)).contractAddress
  assert(rogue)
  await send(deployFactoryData(rogue, owner), undefined, false)
  const factoryData = deployFactoryData(oracle, owner)
  const estimate = await client.estimateGas({ account: owner, data: factoryData })
  const creation = await send(factoryData)
  t.diagnostic('Local Vibenet factory gas ' + creation.gasUsed + ', estimated ' + estimate)
  assert(creation.contractAddress)
  const factory = getAddress(creation.contractAddress)
  const registry = getContract({ abi: factoryAbi, address: factory, client })
  await verifyFactory(client, factory, { oracle, signer, publisher: owner })
  assert.equal(await registry.read.listed([listingKey(original[2])]), legacy)
  await send(createBatchData(3600, [original[2]]), factory, false)
  const start = BigInt(Math.ceil(catalogue[0].closesAt / 3600) * 3600)
  const all = Array.from({ length: 5 }, (_, i) =>
    nextTerms('BTC', 4_900_000_000_000n, start + BigInt(i) * 3600n, 3600),
  ).flat()
  for (const count of [25, 24, 20]) {
    const snapshot = await client.snapshot()
    const rows = all.slice(0, count)
    const data = createBatchData(3600, rows)
    const estimate = await client.estimateGas({ account: owner, to: factory, data })
    const batch = await send(data, factory)
    t.diagnostic('Local Vibenet ' + count + ' terms gas ' + batch.gasUsed + ', estimated ' + estimate)
    assert(batch.gasUsed < cap && estimate < cap)
    const child = (await registry.read.batch([1n])).markets
    await verifyBatch(client, factory, 1n, {
      oracle,
      signer,
      markets: child,
      definitions: rows,
      period: 3600,
      automatic: false,
    })
    if (count !== 20) await client.revert({ id: snapshot })
  }
  const child = (await registry.read.batch([1n])).markets
  const wallet = await send(deployWalletData(child))
  assert(wallet.contractAddress)
  await verifyWallet(client, wallet.contractAddress, { oracle, signer, owner, markets: child })
  t.diagnostic('Local Vibenet wallet gas ' + wallet.gasUsed)
  for (const r of [creation, wallet]) assert(r.gasUsed < cap)
  await setChain(1)
  await assert.rejects(client.call({ account: owner, data: deployWalletData(child) }))
  await assert.rejects(client.call({ account: owner, data: deployFactoryData(oracle, owner) }))
})
