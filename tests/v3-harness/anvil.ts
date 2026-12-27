// Isolated, signed transactions only. Never load a credential, a fork URL, a user
// balance, a persistent Anvil state or an RPC endpoint from the environment.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createTestClient, defineChain, publicActions, http, parseEther, type Address } from 'viem'

const host = '127.0.0.1'
export const localChainId = 31337
export const gasCredit = parseEther('10')

export function localOnly(origin: string) {
  const url = new URL(origin)
  assert(
    url.protocol === 'http:' && url.hostname === host && url.port && url.origin === origin,
    'Only an explicit loopback origin is permitted',
  )
}

export function localClient(rpc: string) {
  localOnly(rpc)
  return createTestClient({
    mode: 'anvil',
    chain: defineChain({
      id: localChainId,
      name: 'OddsFlock V3 isolated Anvil',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [rpc] } },
    }),
    cacheTime: 0,
    pollingInterval: 10,
    transport: http(rpc, {
      retryCount: 0,
      timeout: 8000,
      fetchOptions: { redirect: 'error', credentials: 'omit', cache: 'no-store' },
    }),
  }).extend(publicActions)
}
export type LocalClient = ReturnType<typeof localClient>
export async function assertLocal(client: LocalClient) {
  localOnly(client.chain.rpcUrls.default.http[0])
  assert.equal(await client.getChainId(), localChainId)
  const version = await client.request<{
    Method: 'web3_clientVersion'
    Parameters?: undefined
    ReturnType: string
  }>({ method: 'web3_clientVersion' })
  assert.match(version, /^anvil\b/i)
}

export async function spawnChain(genesis: number) {
  assert(Number.isSafeInteger(genesis) && genesis > 0)
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address() as AddressInfo
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  )
  const rpc = 'http://' + host + ':' + port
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
      String(localChainId),
      '--hardfork',
      'cancun',
      '--timestamp',
      String(genesis),
      '--gas-limit',
      '30000000',
      '--block-base-fee-per-gas',
      '1000000000',
    ],
    { stdio: 'ignore', env: { PATH: process.env.PATH, NODE_ENV: 'test', NO_PROXY: host } },
  )
  const client = localClient(rpc)
  const stop = async () => {
    if (node.exitCode !== null || node.signalCode) return
    const exit = once(node, 'exit')
    node.kill('SIGTERM')
    await exit
  }
  try {
    for (let attempt = 0; attempt < 120; attempt++) {
      assert(node.exitCode === null && !node.signalCode, 'Anvil did not start')
      if (await client.getChainId().catch(() => 0)) {
        await assertLocal(client)
        const initial = await client.getBlock()
        assert.equal(initial.number, 0n)
        assert.equal(initial.timestamp, BigInt(genesis))
        // A deterministic clock keeps historical fixture prices usable and
        // makes each signed call reproducible on a fresh, disconnected EVM.
        await client.setBlockTimestampInterval({ interval: 1 })
        const fund = async (address: Address) => {
          await client.setBalance({ address, value: gasCredit })
        }
        const advance = async (timestamp: number) => {
          const block = await client.getBlock()
          assert(Number.isSafeInteger(timestamp) && timestamp > Number(block.timestamp))
          await client.removeBlockTimestampInterval()
          await client.setNextBlockTimestamp({ timestamp: BigInt(timestamp) })
          await client.mine({ blocks: 1 })
          assert.equal((await client.getBlock()).timestamp, BigInt(timestamp))
          await client.setBlockTimestampInterval({ interval: 1 })
        }
        return { rpc, client, stop, fund, advance }
      }
      await delay(50)
    }
    throw Error('Anvil startup timed out')
  } catch (error) {
    await stop()
    throw error
  }
}
