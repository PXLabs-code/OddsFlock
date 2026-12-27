// Temporary loopback chain. No public RPC, persisted account or shared state.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createTestClient, defineChain, http, parseEther, publicActions, walletActions } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { vibenet } from '../src/eth/deployment'

export async function startLocalEVM(
  onClose: (stop: () => void) => void,
  lockHost?: (url: string) => void,
  genesis?: number,
) {
  const chainId = vibenet.chain
  const host = '127.0.0.1'
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address() as AddressInfo
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  const node = spawn(
    process.execPath,
    [
      'node_modules/@foundry-rs/anvil/bin.mjs',
      '--host',
      host,
      '--port',
      String(port),
      '--chain-id',
      String(chainId),
      '--number',
      String(vibenet.block + 1n),
      ...(genesis ? ['--timestamp', String(genesis)] : []),
      '--quiet',
      '--no-cors',
      '--accounts',
      '0',
    ],
    { stdio: 'ignore', env: { PATH: process.env.PATH, NODE_ENV: 'test' } },
  )
  onClose(() => {
    node.kill('SIGTERM')
  })
  const url = 'http://127.0.0.1:' + port
  lockHost?.(url)
  const chain = defineChain({
    id: chainId,
    name: 'Local OddsFlock fixture',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  })
  const account = privateKeyToAccount(generatePrivateKey())
  const client = createTestClient({
    mode: 'anvil',
    chain,
    account,
    cacheTime: 0,
    pollingInterval: 20,
    transport: http(url, { retryCount: 0, timeout: 3000, fetchOptions: { redirect: 'error' } }),
  })
    .extend(publicActions)
    .extend(walletActions)
  for (let i = 0; i < 100; i++) {
    assert.equal(node.exitCode, null, 'Local Anvil exited')
    if ((await client.getChainId().catch(() => 0)) === chainId) {
      const version = await client.request<{
        Method: 'web3_clientVersion'
        Parameters?: undefined
        ReturnType: string
      }>({ method: 'web3_clientVersion' })
      assert.match(version, /^anvil\b/i)
      assert.equal(await client.getBlockNumber(), vibenet.block + 1n)
      await client.setBalance({ address: account.address, value: parseEther('10') })
      return client
    }
    await delay(50)
  }
  throw Error('Local Anvil did not start')
}
