// Playwright-only V3 replica. The public deployment IDs and catalogue are used
// for verification, never as network destinations. No EVM signing keys exist.
import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Page } from '@playwright/test'
import {
  createTestClient,
  decodeFunctionData,
  defineChain,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  http,
  isAddressEqual,
  isHex,
  keccak256,
  numberToHex,
  parseEther,
  publicActions,
  stringToHex,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { loopback, setupWallet } from '../wallet-fixture'
import { localOnly } from './anvil'
import { bytecode, oracleBytecode } from '../../scripts/v3-bytecode'
import { handleAgentRequest } from '../../src/agents/server'
import { assertNetwork, publicV3 } from '../../src/v3/config'
import { abi, oracleAbi } from '../../src/v3/contract'
import { catalogue } from '../../src/v3/catalogue'
import { checkMarketCount } from '../../src/v3/intent'
import { verifyProof } from '../../src/v3/oracle'
import {
  createV3Client,
  inspectV3Receipt,
  type V3Evidence,
  type V3Portfolio,
  type V3Receipt,
} from '../../packages/agent-client/v3'

const host = '127.0.0.1'
const second = () => Math.floor(Date.now() / 1000)
const { chainId, address, oracle, signer } = publicV3
const env = { PATH: process.env.PATH, NODE_ENV: 'test' as const, NO_PROXY: host }
type Scenario = 'trading' | 'btc-claim'
type Action = 'faucet' | 'buy' | 'sell' | 'settle' | 'claim'
type Controls = {
  calls: number
  action?: Action
  gate?: Promise<void>
  fault?: 'reject' | 'missingHash' | 'calldata' | 'network'
}
type Order = {
  hash: Hash
  action: Action
  value: bigint
  marketId?: number
  shares?: bigint
  yes?: boolean
}
const reads = new Set([
  'eth_chainId',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_getBalance',
  'eth_call',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
])

// Both browser and server-side transports terminate at this allowlist.
// Never forward an unvalidated browser URL, cookies, headers or a redirect.
async function readRpc(rpc: string, body: string, request: typeof fetch) {
  localOnly(rpc)
  assert(body.length > 0 && body.length < 32768)
  const payload = JSON.parse(body)
  const batch = Array.isArray(payload) ? payload : [payload]
  assert(batch.length >= 1 && batch.length <= 5)
  for (const item of batch) {
    assert(
      item.jsonrpc === '2.0' && reads.has(item.method) && (!item.params || Array.isArray(item.params)),
    )
  }
  return request(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(4500),
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
  })
}

type Task =
  | { op: 'api'; path: string; method: string; body?: string }
  | { op: 'inspect'; hash: Hash }
  | { op: 'portfolio'; from: Address; marketId?: number }
type Reply = { body: string; status: number; headers: Record<string, string> }

// Run handleAgentRequest with the real public network object in a separate
// process. Only this process shadows fetch, so parallel tests remain isolated.
function isolatedApi(rpc: string) {
  localOnly(rpc)
  assertNetwork(publicV3)
  const native = globalThis.fetch.bind(globalThis)
  globalThis.fetch = async (input, options) => {
    const request = new Request(input, options)
    assert.equal(request.url, 'https://rpc.vibes.base.org/')
    assert.equal(request.method, 'POST')
    return readRpc(rpc, await request.text(), native)
  }
  const origin = 'http://127.0.0.1'
  const serve = (r: Request) => {
    const url = new URL(r.url)
    assert(url.origin === origin && url.pathname.startsWith('/api/v3/'))
    return handleAgentRequest(r, origin, publicV3)
  }
  const sdk = createV3Client({ origin, fetch: (input, init) => serve(new Request(input, init)) })
  const run = async (task: Task) => {
    if (task.op === 'inspect') {
      const direct = await inspectV3Receipt(task.hash)
      assert.deepEqual(await sdk.receipt({ hash: task.hash }), direct)
      return direct
    }
    if (task.op === 'portfolio')
      return sdk.portfolio({
        from: task.from,
        ...(task.marketId === undefined ? {} : { marketId: task.marketId }),
      })
    assert(
      task.op === 'api' && task.path.startsWith('/api/v3/') && (!task.body || task.body.length <= 16384),
    )
    const reply = await serve(
      new Request(origin + task.path, {
        method: task.method,
        headers: { 'content-type': 'application/json' },
        body: task.body,
      }),
    )
    return {
      body: await reply.text(),
      status: reply.status,
      headers: Object.fromEntries(reply.headers),
    } satisfies Reply
  }
  process.on('message', async ({ id, task }: { id: number; task: Task }) => {
    try {
      process.send?.({ id, value: await run(task) })
    } catch (error) {
      process.send?.({
        id,
        error: error instanceof Error ? error.message.slice(0, 220) : 'Local V3 handler failed',
      })
    }
  })
  process.on('disconnect', () => process.exit(0))
}
if (process.send && process.argv[1]?.endsWith('browser-evm.ts') && process.argv[2] === '--isolated-api') {
  isolatedApi(process.argv[3])
}
function apiBridge(rpc: string) {
  localOnly(rpc)
  const child = fork(resolve('tests/v3-harness/browser-evm.ts'), ['--isolated-api', rpc], {
    execArgv: ['--import', 'tsx'],
    env,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  let index = 0
  const pending = new Map<number, { accept: (value: unknown) => void; fail: (e: Error) => void }>()
  child.on('message', ({ id, value, error }: { id: number; value: unknown; error?: string }) => {
    const wait = pending.get(id)
    if (error !== undefined) wait?.fail(new Error(error))
    else wait?.accept(value)
  })
  child.once('exit', () => {
    for (const wait of pending.values()) wait.fail(new Error('Local V3 bridge exited'))
  })
  async function call<T>(task: Task): Promise<T> {
    assert(child.connected)
    const id = ++index
    const timer = setTimeout(() => pending.get(id)?.fail(new Error('Local V3 handler timed out')), 15000)
    try {
      return await new Promise<T>((accept, fail) => {
        pending.set(id, { accept: (value) => accept(value as T), fail })
        child.send({ id, task })
      })
    } finally {
      clearTimeout(timer)
      pending.delete(id)
    }
  }
  async function stop() {
    if (child.exitCode !== null || child.signalCode) return
    const exit = once(child, 'exit')
    child.kill('SIGTERM')
    await exit
  }
  return { call, stop }
}

function anvil(rpc: string) {
  localOnly(rpc)
  return createTestClient({
    mode: 'anvil',
    cacheTime: 0,
    pollingInterval: 10,
    chain: defineChain({
      id: chainId,
      name: 'OddsFlock isolated browser fixture',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [rpc] } },
    }),
    transport: http(rpc, {
      retryCount: 0,
      timeout: 4000,
      fetchOptions: { redirect: 'error', credentials: 'omit', cache: 'no-store' },
    }),
  }).extend(publicActions)
}
type Anvil = ReturnType<typeof anvil>

// Anvil signs nothing. This accepts only the fresh local wallet or the
// constructor runner, both impersonated solely on this disposable chain.
async function execute(node: Anvil, from: Address, to: Address, data: Hex, gas: bigint) {
  localOnly(node.chain.rpcUrls.default.http[0])
  assert.equal(await node.getChainId(), 84538453)
  const hash = await node.request<{
    Method: 'eth_sendTransaction'
    Parameters: [{ from: Address; to: Address; data: Hex; value: Hex; gas: Hex }]
    ReturnType: Hash
  }>({
    method: 'eth_sendTransaction',
    params: [{ from, to, data, value: '0x0', gas: numberToHex(gas) }],
  })
  const receipt = await node.waitForTransactionReceipt({ hash, timeout: 5000 })
  assert.equal(receipt.status, 'success')
  assert(isAddressEqual(receipt.from, from) && receipt.to && isAddressEqual(receipt.to, to))
  return hash
}

// Run the compiled constructor in-place so ADDRESS, initial token balances,
// and all mapping keys match the pinned IDs. No copied storage slot indices.
async function initialize(node: Anvil) {
  const from = getAddress('0x' + randomBytes(20).toString('hex'))
  await node.setBalance({ address: from, value: parseEther('10') })
  await node.impersonateAccount({ address: from })
  async function install(to: Address, init: Hex, expected: Hash) {
    assert.equal(await node.getCode({ address: to }), undefined)
    await node.setCode({ address: to, bytecode: init })
    const { data: runtime } = await node.call({
      account: from,
      to,
      value: 0n,
      gas: 12_000_000n,
      data: '0x',
    })
    assert(runtime && keccak256(runtime) === expected)
    await execute(node, from, to, '0x', 12_000_000n)
    await node.setCode({ address: to, bytecode: runtime })
  }
  try {
    await install(
      oracle,
      encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] }),
      publicV3.oracleHash,
    )
    const rows = catalogue.map((m) => ({
      asset: stringToHex(m.asset, { size: 32 }),
      target: BigInt(m.targetE8),
      closesAt: BigInt(m.closesAt),
    }))
    await install(
      address,
      encodeDeployData({ abi, bytecode, args: [oracle, publicV3.oracleHash, rows] }),
      publicV3.runtimeHash,
    )
  } finally {
    await node.stopImpersonatingAccount({ address: from })
  }
  const count = await node.readContract({ address, abi, functionName: 'marketCount' })
  assert.equal(count, BigInt(catalogue.length))
  assert.equal(
    await node.readContract({ address, abi, functionName: 'balanceOf', args: [address] }),
    count * 10_000_000_000n,
  )
}

// Replay only the published #1 oracle signature, never a signed transaction.
// The test wallet acquires #2 NO before the agreed close in the disposable EVM.
async function seedBtcClaim(node: Anvil, owner: Address) {
  const record = JSON.parse(readFileSync('docs/evidence/btc-vibenet.json', 'utf8')) as V3Evidence
  const [first, next] = catalogue
  assert.equal(record.chainId, chainId)
  assert.equal(record.contract, address)
  assert.equal(record.oracle, oracle)
  assert.equal(record.signer, signer)
  assert.equal(record.marketId, 1)
  assert.equal(record.asset, 'BTC')
  for (const row of [first, next]) {
    assert.equal(row.asset, record.asset)
    assert.equal(row.closesAt, record.closesAt)
  }
  const { proof } = record
  assert(proof && proof !== '0x' && keccak256(proof) === record.proofHash)
  const observed = await verifyProof(publicV3, 'BTC', first.closesAt, proof)
  assert.equal(observed.priceE8, record.priceE8)
  assert(BigInt(observed.priceE8) >= BigInt(first.targetE8))
  assert(BigInt(observed.priceE8) < BigInt(next.targetE8))
  const submittedAt = first.closesAt + 120
  assert(second() > submittedAt + 1)
  const send = (data: Hex) => execute(node, owner, address, data, 600_000n)
  await send(encodeFunctionData({ abi, functionName: 'faucet' }))
  const price = await node.readContract({
    address,
    abi,
    functionName: 'quote',
    args: [2n, false, true, 40n],
  })
  const deadline = (await node.getBlock()).timestamp + 90n
  await send(
    encodeFunctionData({ abi, functionName: 'buy', args: [2n, false, 40n, price, deadline, 0n] }),
  )
  await node.setNextBlockTimestamp({ timestamp: BigInt(submittedAt) })
  await send(encodeFunctionData({ abi, functionName: 'settle', args: [1n, proof] }))
  const market = await node.readContract({ address, abi, functionName: 'market', args: [2n] })
  assert.equal(market.result, 0n)
  assert.equal(market.sourceMarketId, 1n)
  assert.equal(market.proofHash, record.proofHash)
  assert.equal(market.price, BigInt(observed.priceE8))
}

async function start() {
  assertNetwork(publicV3)
  assert.equal(chainId, 84538453)
  assert.equal(publicV3.rpc, 'https://rpc.vibes.base.org')
  checkMarketCount(publicV3, catalogue.length)
  const genesis = Math.min(second(), ...catalogue.map((m) => m.closesAt)) - 3600
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address() as AddressInfo
  await new Promise<void>((resolve, reject) => socket.close((err) => (err ? reject(err) : resolve())))
  const rpc = 'http://' + host + ':' + port
  const chain = spawn(
    process.execPath,
    [
      'node_modules/@foundry-rs/anvil/bin.mjs',
      '--host',
      host,
      '--port',
      String(port),
      '--chain-id',
      String(chainId),
      '--quiet',
      '--no-cors',
      '--accounts',
      '0',
      '--hardfork',
      'cancun',
      '--timestamp',
      String(genesis),
      '--number',
      String(publicV3.block),
      '--gas-limit',
      '30000000',
    ],
    { env, stdio: 'ignore' },
  )
  const node = anvil(rpc)
  async function stop() {
    if (chain.exitCode !== null || chain.signalCode) return
    const exit = once(chain, 'exit')
    chain.kill('SIGTERM')
    await exit
  }
  try {
    for (let i = 0; i < 120; i++) {
      assert(chain.exitCode === null && !chain.signalCode)
      if (await node.getChainId().catch(() => 0)) {
        assert.equal(await node.getChainId(), chainId)
        const version = await node.request<{
          Method: 'web3_clientVersion'
          Parameters?: undefined
          ReturnType: string
        }>({ method: 'web3_clientVersion' })
        assert.match(version, /^anvil\b/i)
        const block = await node.getBlock()
        assert.equal(block.number, publicV3.block)
        assert.equal(block.timestamp, BigInt(genesis))
        await initialize(node)
        return { node, rpc, stop }
      }
      await delay(50)
    }
    throw Error('Browser fixture Anvil failed to start')
  } catch (error) {
    await stop()
    throw error
  }
}

/** Call before navigating to a loopback page. Always stop in a finally block. */
export async function attachBrowserEvm(page: Page, scenario: Scenario = 'trading') {
  const chain = await start()
  const { node, rpc } = chain
  let child: ReturnType<typeof apiBridge> | undefined
  let stopping: Promise<void> | undefined
  const stop = () =>
    (stopping ??= (async () => {
      try {
        await child?.stop()
      } finally {
        await chain.stop()
      }
    })())
  try {
    const bridge = (child = apiBridge(rpc))
    const controls: Controls = { calls: 0 }
    const failures: string[] = []
    const sent: Order[] = []
    // A freshly compiled Next route may take longer than one quote. Refresh
    // an idle local chain before serving reads, without relaxing the app's
    // block age checks or mining in the background.
    let checkedAt = second()
    let syncing: Promise<void> | undefined
    const refreshClock = async () => {
      if (syncing) return syncing
      if (second() - checkedAt < 15) return
      syncing = (async () => {
        const latest = await node.getBlock()
        const now = second()
        if (BigInt(now) - latest.timestamp >= 10n) {
          await node.setNextBlockTimestamp({ timestamp: BigInt(now - 1) })
          await node.mine({ blocks: 1 })
        }
        checkedAt = now
      })().finally(() => {
        syncing = undefined
      })
      return syncing
    }
    page.on('pageerror', (e) => failures.push(e.message))
    const wallet = await setupWallet(page, {
      localOrder: async (raw) => {
        controls.calls++
        try {
          await controls.gate
          if (controls.fault === 'reject') return { error: { code: 4001, message: 'Rejected' } }
          const tx = raw as { from: Address; to: Address; chainId: Hex; data: Hex; value: Hex }
          assert.deepEqual(Object.keys(tx).sort(), ['chainId', 'data', 'from', 'to', 'value'])
          assert.equal(tx.chainId, numberToHex(chainId))
          assert(isAddressEqual(tx.from, owner) && isAddressEqual(tx.to, address))
          assert.equal(tx.value, '0x0')
          assert(isHex(tx.data) && tx.data.length <= 394)
          const call = decodeFunctionData({ abi, data: tx.data })
          const action = call.functionName
          if (scenario === 'btc-claim') {
            assert(action === 'settle' || action === 'claim')
            assert.equal(action, sent.length === 0 ? 'settle' : 'claim')
            assert(sent.length < 2)
            assert.deepEqual(call.args, action === 'settle' ? [2n, '0x'] : [2n])
          } else assert(action === 'faucet' || action === 'buy' || action === 'sell')
          assert.equal(action, controls.action)
          assert.equal(encodeFunctionData({ abi, ...call }), tx.data)
          let trade: Pick<Order, 'marketId' | 'yes' | 'shares'> =
            scenario === 'btc-claim' ? { marketId: 2 } : {}
          if (call.functionName === 'buy' || call.functionName === 'sell') {
            const [id, yes, shares, limit, deadline, nonce] = call.args
            const terms = catalogue[Number(id) - 1]
            const now = BigInt(second())
            assert(terms && now < BigInt(terms.closesAt) && deadline >= now && deadline <= now + 120n)
            assert(shares >= 1n && shares <= 10_000n && limit > 0n && limit <= shares * 1_000_000n)
            const price = await node.readContract({
              abi,
              address,
              functionName: 'quote',
              args: [id, yes, call.functionName === 'buy', shares],
            })
            assert.equal(limit, price)
            assert.equal(
              nonce,
              await node.readContract({ abi, address, functionName: 'nonces', args: [owner] }),
            )
            trade = { marketId: Number(id), yes, shares }
          }
          const hash = await execute(node, owner, address, tx.data, 600_000n)
          await node.mine({ blocks: 1 }) // The browser waits for at least two confirmations.
          sent.push({ hash, action, value: 0n, ...trade })
          return { value: controls.fault === 'missingHash' ? null : hash }
        } catch (error) {
          failures.push(error instanceof Error ? error.message.slice(0, 220) : 'Local transaction failed')
          return { error: { code: -32000, message: 'Local fixture failed' } }
        }
      },
    })
    const owner = wallet.address
    await node.setBalance({ address: owner, value: parseEther('10') })
    await node.impersonateAccount({ address: owner })
    if (scenario === 'btc-claim') await seedBtcClaim(node, owner)
    await node.setNextBlockTimestamp({ timestamp: BigInt(second() - 1) })
    await node.mine({ blocks: 1 })
    const portfolio = async (marketId?: number) => {
      await refreshClock()
      return bridge.call<V3Portfolio>({ op: 'portfolio', from: owner, marketId })
    }
    const inspect = async (hash: Hash) => {
      await refreshClock()
      return bridge.call<V3Receipt>({ op: 'inspect', hash })
    }
    if (scenario === 'btc-claim') {
      const position = (await portfolio(2)).positions[0]
      assert(position.marketId === 2 && position.no === '40' && !position.claimed)
    } else assert.equal((await portfolio()).balanceMicro, '0')
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'POST, OPTIONS',
    }
    await page.route(publicV3.rpc + '/**', async (route) => {
      try {
        const req = route.request()
        assert.equal(req.url(), publicV3.rpc + '/')
        if (req.method() === 'OPTIONS') return await route.fulfill({ status: 204, headers: cors })
        assert.equal(req.method(), 'POST')
        await refreshClock()
        const body = req.postData()!
        const res = await readRpc(rpc, body, globalThis.fetch)
        const raw = JSON.parse(body),
          results = await res.json()
        if (controls.fault === 'network') {
          const batch = Array.isArray(raw) ? raw : [raw]
          for (const item of Array.isArray(results) ? results : [results]) {
            if (batch.some((q) => q.id === item.id && q.method === 'eth_chainId')) item.result = '0x1'
          }
        }
        await route.fulfill({ headers: cors, json: Array.isArray(results) ? results.reverse() : results })
      } catch (error) {
        failures.push(error instanceof Error ? error.message.slice(0, 220) : 'Blocked unsupported RPC')
        await route.abort()
      }
    })
    await page.route('**/api/v3/**', async (route) => {
      try {
        const req = route.request()
        assert(loopback(req.url()))
        const url = new URL(req.url())
        await refreshClock()
        const result = await bridge.call<Reply>({
          op: 'api',
          method: req.method(),
          path: url.pathname + url.search,
          body: req.postData() ?? undefined,
        })
        if (
          controls.fault === 'calldata' &&
          url.pathname === '/api/v3/prepare/' &&
          result.status === 200
        ) {
          const data = JSON.parse(result.body)
          data.transaction.data = '0x00'
          result.body = JSON.stringify(data)
        }
        await route.fulfill(result)
      } catch (error) {
        failures.push(
          error instanceof Error ? error.message.slice(0, 220) : 'Blocked unsupported V3 request',
        )
        await route.abort()
      }
    })
    return { wallet, owner, controls, sent, failures, stop, portfolio, inspect }
  } catch (error) {
    await stop()
    throw error
  }
}
