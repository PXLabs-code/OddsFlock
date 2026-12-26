// Explicit, one-off integration test on Base's disposable development network.
// No wallet input, RPC override, value transfer, exportable key or default broadcast.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  type Address,
  type Hex,
  createPublicClient,
  defineChain,
  encodeFunctionData,
  getContractAddress,
  http,
  isAddressEqual,
  keccak256,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { abi, bytecode, runtimeHash } from '../src/web3/contract.ts'

const network = defineChain({
  id: 84538453,
  name: 'Base Vibenet',
  nativeCurrency: { name: 'Test ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.vibes.base.org'] } },
  testnet: true,
})
const drip = 'https://api.vibes.base.org/api/vibenet/faucet/drip'
const confirmFlag = '--confirm-vibenet-experiment'
const client = createPublicClient({
  chain: network,
  cacheTime: 0,
  pollingInterval: 1500,
  transport: http(network.rpcUrls.default.http[0], {
    fetchOptions: { redirect: 'error' },
    retryCount: 1,
    timeout: 15_000,
  }),
})
const report = (data: object) =>
  console.log(JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))

export function mode(args: string[]) {
  if (args.length === 1 && args[0] === confirmFlag) return { write: true } as const
  if (args.length === 2 && args[0] === '--verify' && /^0x[0-9a-fA-F]{64}$/.test(args[1])) {
    return { write: false, hash: args[1] as Hex } as const
  }
  throw Error('Expected explicit Vibenet confirmation or a deployment hash for read-only verification.')
}

async function checkNetwork() {
  assert.equal(await client.getChainId(), 84538453)
}

async function checkRuntime(address: Address) {
  const code = await client.getCode({ address })
  assert(code && keccak256(code) === runtimeHash)
}

async function inspect(hash: Hex) {
  await checkNetwork()
  const deployment = await client.getTransactionReceipt({ hash })
  const address = deployment.contractAddress
  assert(deployment.status === 'success' && address && !deployment.to)
  await checkRuntime(address)
  const user = deployment.from
  const market = { abi, address } as const
  const owner = await client.readContract({ ...market, functionName: 'owner' })
  assert(isAddressEqual(owner, user))
  const result = await client.readContract({ ...market, functionName: 'market', args: [1n] })
  const p = await client.readContract({ ...market, functionName: 'position', args: [1n, user] })
  const a = await client.readContract({ ...market, functionName: 'account', args: [user] })
  assert.equal(result.result, 1n)
  assert.deepEqual(p, { yes: 7n, no: 0n, claimed: true, payout: 700n })
  assert.deepEqual(a, { funded: true, nonce: 2n, balance: 1_000_349n })
  report({
    verified: true,
    chainId: network.id,
    address,
    runtimeHash,
    yesShares: p.yes,
    payoutCents: p.payout,
    balanceCents: a.balance,
  })
}

// The only faucet request is for a newly generated address. Never retry a drip or a signed send.
async function requestTestGas(address: Address) {
  assert.equal(await client.getBalance({ address }), 0n)
  const response = await fetch(drip, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address }),
  })
  await response.body?.cancel()
  if (!response.ok) throw new Error('Faucet refused the request')
  for (const wait of [1, 2, 4, 8, 15]) {
    await delay(wait * 1000)
    if ((await client.getBalance({ address })) > 0n) return
  }
  throw Error('Test gas missing')
}

let stage = 'CLI arguments'

async function experiment() {
  stage = 'local contract integrity'
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./contract-build.mjs', import.meta.url)), '--check'],
    { stdio: 'pipe' },
  )
  stage = 'Vibenet preflight'
  await checkNetwork()
  const account = privateKeyToAccount(generatePrivateKey())
  const from = account.address
  const address = getContractAddress({ from, nonce: 0n })
  const market = { abi, address } as const
  assert.equal(await client.getTransactionCount({ address: from }), 0)
  assert.equal(await client.getCode({ address }), undefined)
  const runtime = await client.call({ account: from, data: bytecode })
  assert(runtime.data && keccak256(runtime.data) === runtimeHash)

  stage = 'one official test-gas request'
  await requestTestGas(from)
  report({ chainId: network.id, runtimeHash, officialTestGas: 'received' })

  let nonce = 0
  async function submit(action: string, data: Hex) {
    stage = action + ' preflight'
    await checkNetwork()
    const deploy = nonce === 0
    if (deploy) assert.equal(data, bytecode)
    else await checkRuntime(address)
    assert.equal(await client.getTransactionCount({ address: from, blockTag: 'pending' }), nonce)
    const to = deploy ? undefined : address
    const tx = { to, data, value: 0n }
    const estimate = await client.estimateGas({ account: from, ...tx })
    const gas = (estimate * 12n) / 10n + 1000n
    assert(gas > 0n && gas <= 5_000_000n)
    const maxPriorityFeePerGas = 1_000_000n
    const maxFeePerGas = 2n * (await client.getGasPrice()) + maxPriorityFeePerGas
    assert(maxFeePerGas <= 20_000_000_000n)
    const signed = await account.signTransaction({
      ...tx,
      chainId: network.id,
      type: 'eip1559',
      nonce,
      gas,
      maxPriorityFeePerGas,
      maxFeePerGas,
    })
    stage = action + ' broadcast'
    const hash = await client.request(
      { method: 'eth_sendRawTransaction', params: [signed] },
      { retryCount: 0 },
    )
    assert.equal(hash, keccak256(signed))
    stage = action + ' receipt'
    const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 60_000 })
    assert(
      receipt.status === 'success' &&
        hash === receipt.transactionHash &&
        isAddressEqual(receipt.from, from),
    )
    const destination = deploy ? receipt.contractAddress : receipt.to
    assert(destination && isAddressEqual(destination, address))
    report({ action, hash, block: receipt.blockNumber, gas: receipt.gasUsed, contract: address })
    nonce++
    return hash
  }

  const hash = await submit('deploy', bytecode)
  stage = 'owner and runtime'
  await checkRuntime(address)
  assert(isAddressEqual(await client.readContract({ ...market, functionName: 'owner' }), from))
  const close = (await client.getBlock()).timestamp + 90n
  await submit(
    'createMarket',
    encodeFunctionData({
      abi,
      functionName: 'createMarket',
      args: ['PredictX disposable smoke test', 'Test outcome YES at close. No value.', close, 5000n],
    }),
  )
  await submit('faucet', encodeFunctionData({ abi, functionName: 'faucet' }))
  const accountState = () => client.readContract({ ...market, functionName: 'account', args: [from] })
  stage = 'account and purchase quote'
  assert.deepEqual(await accountState(), { funded: true, nonce: 0n, balance: 1_000_000n })
  const cost = await client.readContract({
    ...market,
    functionName: 'quote',
    args: [1n, true, true, 10n],
  })
  assert.equal(cost, 501n)
  await submit(
    'buy',
    encodeFunctionData({ abi, functionName: 'buy', args: [1n, true, 10n, cost, close, 0n] }),
  )
  stage = 'sale quote'
  const proceeds = await client.readContract({
    ...market,
    functionName: 'quote',
    args: [1n, true, false, 3n],
  })
  assert.equal(proceeds, 150n)
  await submit(
    'sell',
    encodeFunctionData({ abi, functionName: 'sell', args: [1n, true, 3n, proceeds, close, 1n] }),
  )
  stage = 'pre-settlement reconciliation'
  assert.deepEqual(await accountState(), {
    funded: true,
    nonce: 2n,
    balance: 1_000_000n - cost + proceeds,
  })
  stage = 'market close'
  const remaining = close - (await client.getBlock()).timestamp
  assert(remaining <= 90n)
  if (remaining > 0n) await delay(Number(remaining) * 1000 + 1500)
  const latest = await client.getBlock()
  assert(latest.timestamp >= close && latest.timestamp < close + 86_400n)
  await submit('resolve', encodeFunctionData({ abi, functionName: 'resolve', args: [1n, true] }))
  await submit('claim', encodeFunctionData({ abi, functionName: 'claim', args: [1n] }))
  return hash
}

export async function runVibenet(args: string[]) {
  const selection = mode(args)
  const hash = selection.write ? await experiment() : selection.hash
  stage = 'read-only verification'
  await inspect(hash)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runVibenet(process.argv.slice(2)).catch(() => {
    // Never surface SDK error payloads, which may contain raw requests or signed bytes.
    console.error('Vibenet stopped at ' + stage + '. No automatic resubmission.')
    process.exitCode = 1
  })
}
