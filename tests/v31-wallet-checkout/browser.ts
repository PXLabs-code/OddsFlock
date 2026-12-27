// No private key or fork. All requests are routed to the fresh loopback EVM
// and every simulated sender is an impersonated, non-signing public address.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  encodeDeployData,
  getAddress,
  keccak256,
  numberToHex,
  stringToHex,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { abi, oracleAbi } from '../../src/v3/contract'
import { seriesBySlug } from '../../src/v31/series/registry'
import { bytecode, oracleBytecode } from '../../scripts/v3-bytecode'
import { localClient, localOnly } from '../v3-harness/anvil'
import type { Session, Provider } from '../../src/web3/client'

export const slug = 'btc-hour-a'
export const random = () => getAddress('0x' + randomBytes(20).toString('hex'))
const methods = new Set([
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

export async function browser(t: TestContext) {
  const { net, catalogue } = seriesBySlug(slug)!
  assert.equal(net.chainId, 84538453)
  const host = '127.0.0.1',
    socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address() as AddressInfo
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  )
  const rpc = 'http://' + host + ':' + port
  const genesis = catalogue[0].closesAt - 3600
  const node = spawn(
    process.execPath,
    [
      'node_modules/@foundry-rs/anvil/bin.mjs',
      '--host',
      host,
      '--port',
      String(port),
      '--quiet',
      '--no-cors',
      '--accounts',
      '0',
      '--chain-id',
      String(net.chainId),
      '--hardfork',
      'cancun',
      '--timestamp',
      String(genesis),
      '--number',
      String(net.block),
      '--gas-limit',
      '30000000',
    ],
    { stdio: 'ignore', env: { PATH: process.env.PATH, NODE_ENV: 'test', NO_PROXY: host } },
  )
  t.after(async () => {
    if (node.exitCode !== null || node.signalCode) return
    const done = once(node, 'exit')
    node.kill('SIGTERM')
    await done
  })
  const evm = localClient(rpc)
  for (let i = 0; i < 120; i++) {
    if (await evm.getChainId().catch(() => 0)) break
    assert.equal(node.exitCode, null)
    await delay(50)
  }
  assert.equal(await evm.getChainId(), net.chainId)
  assert.equal((await evm.getBlock()).number, net.block)
  const version = await evm.transport.request({ method: 'web3_clientVersion' })
  assert.match(String(version), /^anvil\b/i)
  await evm.setBlockTimestampInterval({ interval: 1 })
  const actor = random(),
    owner = random(),
    other = random()
  for (const from of [actor, owner, other]) {
    await evm.setBalance({ address: from, value: 10n ** 19n })
    await evm.impersonateAccount({ address: from })
  }
  let now = genesis * 1000
  const sync = async () => {
    now = Number((await evm.getBlock()).timestamp) * 1000
  }
  async function mine(n = 1) {
    await evm.mine({ blocks: n })
    await sync()
  }
  async function send(from: Address, data: Hex, to?: Address, gas = 6000000n) {
    localOnly(evm.chain.rpcUrls.default.http[0])
    assert.equal(await evm.getChainId(), net.chainId)
    const hash = await evm.request<{
      Method: 'eth_sendTransaction'
      Parameters: [{ from: Address; to?: Address; data: Hex; value: Hex; gas: Hex }]
      ReturnType: Hash
    }>({
      method: 'eth_sendTransaction',
      params: [{ from, to, data, value: '0x0', gas: numberToHex(gas) }],
    })
    await sync()
    return hash
  }
  async function install(target: Address, init: Hex, expected: Hash) {
    await evm.setCode({ address: target, bytecode: init })
    const { data } = await evm.call({ account: actor, to: target, data: '0x', gas: 15000000n })
    assert(data && keccak256(data) === expected)
    // A transaction hash can arrive before Anvil executes the constructor.
    // Keep the init code in place until its storage writes are confirmed.
    const hash = await send(actor, '0x', target, 15000000n)
    const receipt = await evm.waitForTransactionReceipt({
      hash,
      timeout: 5000,
      checkReplacement: false,
    })
    assert.equal(receipt.status, 'success')
    await evm.setCode({ address: target, bytecode: data })
  }
  await install(
    net.oracle,
    encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [net.signer] }),
    net.oracleHash,
  )
  const rows = catalogue.map((m) => ({
    asset: stringToHex(m.asset, { size: 32 }),
    target: BigInt(m.targetE8),
    closesAt: BigInt(m.closesAt),
  }))
  await install(
    net.address,
    encodeDeployData({ abi, bytecode, args: [net.oracle, net.oracleHash, rows] }),
    net.runtimeHash,
  )
  await mine()
  t.mock.method(Date, 'now', () => now)
  const session: Session = { address: owner, chainId: net.chainId, expiresAt: now + 3600000 }
  const stored = new Map<string, string>()
  const state = {
    blocked: false,
    valid: true,
    connected: owner,
    session: session as Session | null,
    sendCount: 0,
    prompted: 0,
    sessionReads: 0,
    logoutOn: 0,
    network: numberToHex(net.chainId),
  }
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, data: string) => {
      if (state.blocked) throw Error('quota')
      stored.set(key, data)
    },
    removeItem: (key: string) => stored.delete(key),
  }
  const held = new Set<string>()
  const locks = {
    async request(
      name: string,
      options: { ifAvailable: boolean },
      work: (token: unknown) => Promise<unknown>,
    ) {
      assert.equal(options.ifAvailable, true)
      if (held.has(name)) return work(null)
      held.add(name)
      try {
        return await work({ name })
      } finally {
        held.delete(name)
      }
    },
  }
  const target = new EventTarget(),
    origin = new URL('https://oddsflock.test')
  const original = globalThis.fetch
  const mockFetch: typeof fetch = async (input, init) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (path === '/api/wallet/') {
      assert.equal(JSON.parse(String(init?.body)).action, 'session')
      ++state.sessionReads
      return Response.json({ session: state.sessionReads === state.logoutOn ? null : state.session })
    }
    if (path === rpc || path === rpc + '/') return original(input, init)
    const req = new Request(input, init)
    assert.equal(req.url, net.rpc + '/')
    const body = await req.text(),
      payload = JSON.parse(body)
    const batch = Array.isArray(payload) ? payload : [payload]
    assert(batch.length > 0 && batch.length <= 5 && batch.every((row) => methods.has(row.method)))
    return original(rpc, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      credentials: 'omit',
    })
  }
  const browser = {
    window: target,
    location: origin,
    navigator: { locks },
    localStorage: storage,
    fetch: mockFetch,
  }
  for (const [name, value] of Object.entries(browser)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  type Call = { from: Address; to?: Address; chainId: Hex; data: Hex; value: Hex }
  const provider = (wallet: (tx: Call) => Promise<unknown>): Provider => ({
    async request({ method, params }) {
      if (method === 'eth_chainId') return state.network
      if (method === 'eth_accounts') return [state.connected]
      assert.equal(method, 'eth_sendTransaction')
      assert.equal(params?.length, 1)
      const tx = params![0] as Call
      assert.equal(tx.chainId, numberToHex(net.chainId))
      assert.equal(tx.from, owner)
      assert.equal(tx.value, '0x0')
      assert.deepEqual(
        Object.keys(tx).sort(),
        ['chainId', 'from', 'data', 'value', ...(tx.to ? ['to'] : [])].sort(),
      )
      state.sendCount++
      return wallet(tx)
    },
  })
  return { stored, target, held, net, owner, other, state, send, provider, session, mine, evm }
}
