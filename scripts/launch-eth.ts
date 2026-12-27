// Optional one-off publication to Base's official, resettable preview network.
// No input key, account override, RPC override, mainnet or transferable assets.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  getContractAddress,
  http,
  isAddressEqual,
  keccak256,
  type Address,
  type Hex,
  type Hash,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { abi, bytecode, runtimeHash } from '../src/eth/contract'
import { SEED, UNIT } from '../src/eth/pricing'

const rpc = 'https://rpc.vibes.base.org'
const chain = defineChain({
  id: 84538453,
  name: 'Base Vibenet',
  nativeCurrency: { name: 'Test ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
  testnet: true,
})
const c = createPublicClient({
  chain,
  cacheTime: 0,
  ccipRead: false,
  pollingInterval: 1250,
  transport: http(rpc, { retryCount: 0, timeout: 15000, fetchOptions: { redirect: 'error' } }),
})
const log = (event: object) =>
  console.log(JSON.stringify(event, (_, v) => (typeof v === 'bigint' ? String(v) : v)))
let stage = 'arguments'
export function parseMode(args: string[]) {
  if (!args.length) return 'simulate'
  if (args.length === 1 && args[0] === '--publish-vibenet-test-eth') return 'publish'
  throw Error('Only --publish-vibenet-test-eth is supported. Omit for read-only validation.')
}
async function network() {
  assert.equal(await c.getChainId(), 84538453)
  const b = await c.getBlock()
  assert(b.gasLimit >= 4000000n && Math.abs(Number(b.timestamp) - Date.now() / 1000) < 45)
}
async function getTestETH(address: Address) {
  // One faucet request for this fresh disposable address, never retried on failure.
  stage = 'test ETH faucet'
  const response = await fetch('https://api.vibes.base.org/api/vibenet/faucet/drip', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address }),
    redirect: 'error',
    signal: AbortSignal.timeout(25000),
  })
  await response.body?.cancel()
  assert(response.ok)
  for (const seconds of [1, 2, 4, 8, 15]) {
    await delay(seconds * 1000)
    const wei = await c.getBalance({ address })
    if (wei >= 4n * SEED) {
      log({ stage, wei })
      return
    }
  }
  throw Error('Test ETH not received')
}

async function launch() {
  const mode = parseMode(process.argv.slice(2))
  stage = 'compiler parity'
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./build-eth.mjs', import.meta.url)), '--check'],
    { stdio: 'pipe' },
  )
  assert.equal(SEED, 10n ** 16n)
  assert.equal(UNIT, 10n ** 12n)
  stage = 'chain and runtime simulation'
  await network()
  const account = privateKeyToAccount(generatePrivateKey()),
    from = account.address
  const address = getContractAddress({ from, nonce: 0n })
  assert.equal(await c.getTransactionCount({ address: from }), 0)
  assert.equal(await c.getBalance({ address: from }), 0n)
  assert.equal(await c.getCode({ address }), undefined)
  const runtime = await c.call({ account: from, data: bytecode })
  assert(runtime.data && keccak256(runtime.data) === runtimeHash)
  log({ mode, chainId: chain.id, from, address, runtimeHash })
  if (mode === 'simulate') return
  await getTestETH(from)
  async function contract() {
    const code = await c.getCode({ address })
    assert(code && keccak256(code) === runtimeHash)
  }
  let total = 0n
  async function submit(nonce: number, data: Hex, value: bigint) {
    stage = 'preflight ' + nonce
    assert(nonce >= 0 && nonce <= 3)
    const to = nonce === 0 ? undefined : address
    await network()
    assert.equal(await c.getTransactionCount({ address: from, blockTag: 'pending' }), nonce)
    if (nonce) {
      await contract()
      assert.equal(data, encodeFunctionData({ abi, functionName: 'openRound', args: [BigInt(nonce)] }))
      assert.equal(value, SEED)
    } else {
      assert.equal(data, bytecode)
      assert.equal(value, 0n)
    }
    const tx = { to, data, value }
    const estimate = await c.estimateGas({ ...tx, account: from })
    const gas = (estimate * 12n) / 10n + 1000n
    const maxPriorityFeePerGas = 1_000_000n
    const maxFeePerGas = 2n * (await c.getGasPrice()) + maxPriorityFeePerGas
    const max = gas * maxFeePerGas + value
    total += max
    assert(gas > 0n && gas <= 5000000n && maxFeePerGas <= 10_000_000_000n && total <= 9n * SEED)
    assert((await c.getBalance({ address: from })) > max)
    const signed = await account.signTransaction({
      ...tx,
      type: 'eip1559',
      chainId: chain.id,
      nonce,
      gas,
      maxFeePerGas,
      maxPriorityFeePerGas,
    })
    const expected = keccak256(signed)
    log({ action: nonce ? 'openRound' : 'deploy', nonce, hash: expected, value })
    stage = 'submit ' + nonce
    const hash = await c.request(
      { method: 'eth_sendRawTransaction', params: [signed] },
      { retryCount: 0 },
    )
    assert.equal(hash, expected)
    stage = 'receipt ' + nonce
    const r = await c.waitForTransactionReceipt({
      hash,
      confirmations: 2,
      checkReplacement: false,
      timeout: 60000,
    })
    assert.equal(r.status, 'success')
    assert(r.transactionHash === hash && isAddressEqual(r.from, from))
    const dest = nonce ? r.to : r.contractAddress
    assert(dest && isAddressEqual(dest, address))
    const mined = await c.getTransaction({ hash })
    assert(
      mined.input === data &&
        mined.value === value &&
        mined.chainId === chain.id &&
        mined.blockHash === r.blockHash,
    )
    log({ hash, block: r.blockNumber, gas: r.gasUsed })
    return r
  }
  const deployment = await submit(0, bytecode, 0n)
  const rounds: Hash[] = []
  for (const kind of [1n, 2n, 3n]) {
    const data = encodeFunctionData({ abi, functionName: 'openRound', args: [kind] })
    const r = await submit(Number(kind), data, SEED)
    rounds.push(r.transactionHash)
    const id = await c.readContract({ address, abi, functionName: 'activeRound', args: [kind] })
    const m = await c.readContract({ address, abi, functionName: 'market', args: [id] })
    assert(isAddressEqual(m.liquidityProvider, from) && m.kind === kind && m.collateral >= SEED)
    log({ id, kind, close: new Date(Number(m.closesAt) * 1000).toISOString() })
  }
  await contract()
  await network()
  // Only public data is recorded. Discarding this ephemeral signer strands the
  // seeder's residual, valueless test ETH. No user address or funds are involved.
  log({
    release: {
      chain: chain.id,
      address,
      block: deployment.blockNumber,
      transaction: deployment.transactionHash,
      rounds,
    },
  })
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  launch().catch(() => {
    console.error(
      'Stopped at ' + stage + '. Inspect any reported transaction hashes before another attempt.',
    )
    process.exitCode = 1
  })
