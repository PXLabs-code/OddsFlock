// Each invocation owns one short-lived, unforked node. No transaction is signed.
// Only a local SIWE login message ever reaches the ephemeral test wallet key.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import type { Page } from '@playwright/test'
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeFunctionData,
  encodeDeployData,
  getAddress,
  isHex,
  keccak256,
  numberToHex,
  stringToHex,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { walletAbi, walletRuntimeHash } from '../../src/v31/contracts'
import {
  configureData,
  faucetData,
  revokeData,
  rotateData,
  tradeData,
  withdrawData,
  type Policy,
} from '../../src/v31/contracts/calls'
import { walletBytecode } from '../../src/v31/contracts/wallet-bytecode'
import { abi, oracleAbi } from '../../src/v3/contract'
import { seriesBySlug } from '../../src/v31/series/registry'
import { bytecode, oracleBytecode } from '../../scripts/v3-bytecode'
import { localClient, localOnly } from '../v3-harness/anvil'
import { setupWallet } from '../wallet-fixture'

export const slug = 'btc-hour-a'
const { net, catalogue } = seriesBySlug(slug)!
const create = encodeDeployData({ abi: walletAbi, bytecode: walletBytecode, args: [net.address] })
const random = () => getAddress('0x' + randomBytes(20).toString('hex'))
const unix = () => Math.floor(Date.now() / 1000)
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
type Expected =
  | { action: 'deploy' | 'faucet' | 'revoke' }
  | { action: 'configure'; agent: Address; yesMask: bigint; noMask: bigint; hours?: 1 | 6 }
  | { action: 'rotate'; agent: Address }
  | { action: 'withdraw'; amount: bigint }
  | { action: 'buy' | 'sell'; id: number; shares: number; signer: 'agent' | 'owner' }
type Sent = { action: Expected['action']; hash: Hash; inputHash: Hash }

async function isolated() {
  assert(net.chainId === 84538453 && net.rpc === 'https://rpc.vibes.base.org')
  const host = '127.0.0.1',
    socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address() as AddressInfo
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  )
  const rpc = 'http://' + host + ':' + port
  localOnly(rpc)
  const genesis = Math.min(unix(), catalogue[0].closesAt) - 3600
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
  const stop = async () => {
    if (node.exitCode !== null || node.signalCode) return
    const done = once(node, 'exit')
    node.kill('SIGTERM')
    await done
  }
  try {
    const evm = localClient(rpc)
    for (let i = 0; i < 120; i++) {
      if (await evm.getChainId().catch(() => 0)) break
      assert.equal(node.exitCode, null)
      await delay(50)
    }
    assert.equal(await evm.getChainId(), net.chainId)
    assert.equal((await evm.getBlock()).number, net.block)
    assert.match(String(await evm.transport.request({ method: 'web3_clientVersion' })), /^anvil\b/i)
    const actor = random()
    const fund = async (address: Address) => {
      await evm.setBalance({ address, value: 10n ** 19n })
      await evm.impersonateAccount({ address })
    }
    await fund(actor)
    await evm.setBlockTimestampInterval({ interval: 1 })
    async function execute(from: Address, data: Hex, to?: Address, gas = 5000000n) {
      localOnly(evm.chain.rpcUrls.default.http[0])
      assert.equal(await evm.getChainId(), 84538453)
      const hash = await evm.request<{
        Method: 'eth_sendTransaction'
        Parameters: [{ from: Address; to?: Address; data: Hex; value: Hex; gas: Hex }]
        ReturnType: Hash
      }>({
        method: 'eth_sendTransaction',
        params: [{ from, to, data, value: '0x0', gas: numberToHex(gas) }],
      })
      const r = await evm.waitForTransactionReceipt({ hash, timeout: 5000, checkReplacement: false })
      assert.equal(r.status, 'success')
      return r
    }
    async function install(to: Address, init: Hex, expected: Hash) {
      await evm.setCode({ address: to, bytecode: init })
      const { data } = await evm.call({ account: actor, to, data: '0x', gas: 15000000n })
      assert(data && keccak256(data) === expected)
      await execute(actor, '0x', to, 15000000n)
      await evm.setCode({ address: to, bytecode: data })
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
    await evm.stopImpersonatingAccount({ address: actor })
    await evm.removeBlockTimestampInterval()
    await evm.setNextBlockTimestamp({ timestamp: BigInt(unix() - 4) })
    await evm.mine({ blocks: 1 })
    return { evm, rpc, fund, execute, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

export async function attachDelegateEvm(page: Page, agentPage?: Page) {
  const { evm, rpc, fund, execute, stop } = await isolated()
  const controls: { expected?: Expected; fault?: 'reject' | 'lost'; calls: number } = { calls: 0 }
  const sent: Sent[] = [],
    failures: string[] = []
  let agent = random()
  const next = random()
  let wallet: Address | undefined, owner: Address
  const bound = () => {
    assert(wallet)
    return wallet
  }
  const walletRead = () => ({ address: bound(), abi: walletAbi })
  const policy = () => evm.readContract({ ...walletRead(), functionName: 'policy' })
  const balance = (account = bound()) =>
    evm.readContract({ address: net.address, abi, functionName: 'balanceOf', args: [account] })
  const nonce = () => evm.readContract({ ...walletRead(), functionName: 'nonce' })
  const position = (id: number) =>
    evm.readContract({ address: net.address, abi, functionName: 'position', args: [BigInt(id), bound()] })
  // These role checks are eth_call simulations only. A separate agent context
  // can transact solely through the explicit order verification below.
  async function authority(id: number, current: 'agent' | 'next' | 'revoked') {
    assert(Number.isSafeInteger(id) && id > 0 && id <= catalogue.length)
    const expiry = (await evm.getBlock()).timestamp + 80n
    const orderNonce = await nonce()
    const simulate = async (account: Address, yes: boolean, shares: bigint) => {
      const args = [BigInt(id), yes, true, shares] as const
      const total = await evm.readContract({ address: net.address, abi, functionName: 'quote', args })
      const call = await evm.simulateContract({
        ...walletRead(),
        account,
        functionName: 'trade',
        args: [...args, total, expiry, orderNonce],
      })
      assert.equal(call.result, total)
    }
    function reason(expected: string) {
      return (e: unknown) => {
        if (!(e instanceof BaseError)) return false
        const detail = e.walk((x) => x instanceof ContractFunctionRevertedError)
        return detail instanceof ContractFunctionRevertedError && detail.data?.errorName === expected
      }
    }
    for (const account of [agent, next]) {
      await assert.rejects(
        evm.simulateContract({ ...walletRead(), account, functionName: 'withdraw', args: [1n] }),
        reason('OwnerOnly'),
      )
      if ((current === 'agent' && account === agent) || (current === 'next' && account === next)) {
        await simulate(account, true, 1n)
        await assert.rejects(simulate(account, false, 1n), reason('NotAllowed'))
        await assert.rejects(simulate(account, true, 64n), reason('TradeLimit'))
      } else await assert.rejects(simulate(account, true, 1n), reason('AgentOnly'))
    }
    assert.equal(await nonce(), orderNonce)
  }
  async function act(data: Hex, expected: Expected, sender: Address) {
    if (expected.action === 'deploy') {
      assert(!wallet && data === create)
    } else {
      const decoded = decodeFunctionData({ abi: walletAbi, data })
      assert.equal(decoded.functionName, 'shares' in expected ? 'trade' : expected.action)
      if ('shares' in expected) {
        assert(decoded.functionName === 'trade')
        const [id, yes, buy, shares, limitMicro, deadline, n] = decoded.args
        assert(
          id === BigInt(expected.id) &&
            yes &&
            buy === (expected.action === 'buy') &&
            shares === BigInt(expected.shares),
        )
        assert(deadline > BigInt(unix()) && deadline <= BigInt(unix() + 95) && n === (await nonce()))
        const total = await evm.readContract({
          address: net.address,
          abi,
          functionName: 'quote',
          args: [id, yes, buy, shares],
        })
        assert.equal(limitMicro, total)
        assert.equal(data, tradeData({ id, yes, buy, shares, limitMicro, deadline, nonce: n }))
      } else if (expected.action === 'configure') {
        assert(decoded.functionName === 'configure')
        const p: Policy = decoded.args[0]
        assert(
          p.agent === expected.agent && p.yesMask === expected.yesMask && p.noMask === expected.noMask,
        )
        const deviation = Number(p.expiresAt) - unix() - (expected.hours ?? 1) * 3600
        assert(deviation >= -100 && deviation <= 5)
        assert.equal(p.budgetMicro, 100000000n)
        assert.equal(p.dailyMicro, 25000000n)
        assert.equal(p.perTradeMicro, 5000000n)
        assert.equal(p.maxRiskMicro, 15000000n)
        assert.equal(p.maxBuyBps, 6500)
        assert.equal(p.minSellBps, 3000)
        assert.equal(p.maxSlippageBps, 100)
        assert(configureData(p) === data)
      } else if (expected.action === 'rotate') assert(data === rotateData(expected.agent))
      else if (expected.action === 'withdraw') assert(data === withdrawData(expected.amount))
      else if (expected.action === 'revoke') assert(data === revokeData())
      else assert(data === faucetData())
    }
    if (controls.fault === 'reject')
      return { error: { code: 4001, message: 'Local user rejected the request' } }
    const receipt = await execute(sender, data, expected.action === 'deploy' ? undefined : bound())
    if (expected.action === 'deploy') {
      assert(receipt.contractAddress)
      wallet = getAddress(receipt.contractAddress)
      const code = await evm.getCode({ address: wallet })
      assert(code && keccak256(code) === walletRuntimeHash)
      assert.equal(await evm.readContract({ ...walletRead(), functionName: 'owner' }), owner)
      assert.equal(await evm.readContract({ ...walletRead(), functionName: 'markets' }), net.address)
    }
    await evm.mine({ blocks: 1 })
    sent.push({ action: expected.action, hash: receipt.transactionHash, inputHash: keccak256(data) })
    return { value: controls.fault === 'lost' ? null : receipt.transactionHash }
  }
  async function bind(page: Page, role: 'owner' | 'agent') {
    const login = await setupWallet(page, {
      localOrder: async (raw) => {
        controls.calls++
        const expected = controls.expected
        delete controls.expected
        try {
          assert(expected && raw && typeof raw === 'object')
          const tx = raw as { from: Address; to?: Address; value: Hex; chainId: Hex; data: Hex }
          assert.deepEqual(
            Object.keys(tx).sort(),
            ['from', 'value', 'chainId', 'data', ...(expected.action === 'deploy' ? [] : ['to'])].sort(),
          )
          assert.equal(role, 'signer' in expected ? expected.signer : 'owner')
          assert.equal(tx.from, role === 'owner' ? owner : agent)
          assert.equal(tx.to, expected.action === 'deploy' ? undefined : bound())
          assert.equal(tx.chainId, numberToHex(net.chainId))
          assert.equal(tx.value, '0x0')
          assert(isHex(tx.data))
          return await act(tx.data, expected, tx.from)
        } catch (error) {
          failures.push(
            'Unsigned intent mismatch ' +
              (error instanceof Error ? error.message.slice(0, 160) : 'unknown'),
          )
          return { error: { code: 4100, message: 'Action outside this test' } }
        }
      },
    })
    await fund(login.address)
    // This page talks directly to the read-only RPC. Do not let an unexpected
    // app API route proxy a chain request outside this fixture.
    await page.route(/\/api\/(?:v[0-9]+|mcp)(?:\/|[?]|$)/, (route) => route.abort())
    await page.route(net.rpc + '/', async (route) => {
      const request = route.request()
      try {
        assert.equal(request.url(), net.rpc + '/')
        const headers = {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'content-type',
          'access-control-allow-methods': 'POST, OPTIONS',
        }
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
        assert.equal(request.method(), 'POST')
        const body = request.postData()
        assert(body && body.length < 128 * 1024)
        const payload = JSON.parse(body),
          batch = Array.isArray(payload) ? payload : [payload]
        assert(batch.length > 0 && batch.length <= 5)
        for (const item of batch) assert(item.jsonrpc === '2.0' && methods.has(item.method))
        if (batch.some((row) => row.method === 'eth_getBlockByNumber' && row.params[0] === 'latest')) {
          const b = await evm.getBlock()
          if (unix() - Number(b.timestamp) > 15) await evm.mine({ blocks: 1 })
        }
        localOnly(rpc)
        const result = await fetch(rpc, {
          method: 'POST',
          body,
          headers: { 'content-type': 'application/json' },
          redirect: 'error',
          credentials: 'omit',
          signal: AbortSignal.timeout(4000),
        })
        assert(result.ok)
        await route.fulfill({
          status: 200,
          headers,
          contentType: 'application/json',
          body: await result.text(),
        })
      } catch (error) {
        if (!page.isClosed())
          failures.push('RPC ' + (error instanceof Error ? error.message.slice(0, 160) : 'failed'))
        await route.abort().catch(() => {})
      }
    })
    page.on('pageerror', (error) => failures.push('Render ' + error.message.slice(0, 160)))
    return login
  }
  try {
    const login = await bind(page, 'owner')
    owner = login.address
    const second = agentPage ? await bind(agentPage, 'agent') : undefined
    if (second) agent = second.address
    return {
      login,
      second,
      position,
      owner,
      agent,
      next,
      controls,
      sent,
      failures,
      net,
      bound,
      balance,
      policy,
      nonce,
      authority,
      stop,
    }
  } catch (error) {
    await stop()
    throw error
  }
}
export type Bridge = Awaited<ReturnType<typeof attachDelegateEvm>>
