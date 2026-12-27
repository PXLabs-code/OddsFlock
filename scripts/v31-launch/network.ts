import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { rename, writeFile } from 'node:fs/promises'
import {
  createPublicClient,
  getAddress,
  getContractAddress,
  http,
  isAddressEqual,
  keccak256,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { publicV3 as net } from '../../src/v3/config'
import { oracleAbi } from '../../src/v3/contract'
import type { RecordTx } from './plan'

const rpc = 'https://rpc.vibes.base.org'
export const client = createPublicClient({
  ccipRead: false,
  cacheTime: 0,
  pollingInterval: 1100,
  transport: http(rpc, {
    retryCount: 0,
    timeout: 18000,
    fetchOptions: {
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    },
  }),
})
export const json = (v: unknown, n?: number) =>
  JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x), n)
export const progress = (v: object) => console.log(json(v))

export async function snapshot(file: string, value: unknown) {
  const tmp = file + '.tmp'
  await writeFile(tmp, json(value, 2) + '\n', { mode: 0o600 })
  await rename(tmp, file)
}

export async function network() {
  assert.equal(rpc, net.rpc)
  const [id, block] = await Promise.all([client.getChainId(), client.getBlock()])
  assert.equal(id, 84538453)
  assert(
    block.number > net.block &&
      block.gasLimit >= 5_700_000n &&
      Math.abs(Number(block.timestamp) - Date.now() / 1000) < 50,
  )
  return block
}
export async function original() {
  const tip = await network()
  const [market, oracle, signer] = await Promise.all([
    client.getCode({ address: net.address }),
    client.getCode({ address: net.oracle }),
    client.readContract({ address: net.oracle, abi: oracleAbi, functionName: 'signer' }),
  ])
  assert(
    market &&
      oracle &&
      keccak256(market) === net.runtimeHash &&
      keccak256(oracle) === net.oracleHash &&
      isAddressEqual(signer, net.signer),
  )
  return tip
}
export async function readOnly<T>(title: string, work: () => Promise<T>, limit = 5): Promise<T> {
  for (let i = 0; i < limit; i++) {
    try {
      return await work()
    } catch (error) {
      // Emit a bounded category only. Do not log the transport request or a signed transaction.
      progress({
        read: title,
        attempt: i + 1,
        issue: error instanceof Error ? error.name : 'unavailable',
      })
      if (i + 1 === limit) throw Error(title + ' verification failed')
      await delay(Math.min(12000, 1250 * 2 ** i))
    }
  }
  throw Error('Invalid read limit')
}

export async function confirmed(
  kind: string,
  hash: Hash,
  from: Address,
  nonce: number,
  to: Address | undefined,
  data: Hex,
): Promise<RecordTx> {
  const [r, tx, head] = await Promise.all([
    client.getTransactionReceipt({ hash }),
    client.getTransaction({ hash }),
    network(),
  ])
  const block = await client.getBlock({ blockNumber: r.blockNumber })
  assert(
    head.number >= r.blockNumber + 2n &&
      block.hash === r.blockHash &&
      r.transactionHash === hash &&
      block.transactions[r.transactionIndex] === hash,
  )
  assert(
    tx.blockHash === block.hash &&
      tx.hash === hash &&
      r.status === 'success' &&
      isAddressEqual(r.from, from) &&
      isAddressEqual(tx.from, from),
  )
  assert(
    tx.value === 0n &&
      tx.chainId === 84538453 &&
      tx.nonce === nonce &&
      tx.input === data &&
      tx.type === 'eip1559',
  )
  assert(
    tx.gas <= 6_000_000n && tx.maxFeePerGas <= 4_000_000_000n && tx.maxPriorityFeePerGas <= 1_000_000n,
  )
  assert(r.gasUsed <= tx.gas && r.effectiveGasPrice > 0n && r.effectiveGasPrice <= tx.maxFeePerGas)
  const created = to ? null : getContractAddress({ from, nonce: BigInt(nonce) })
  if (to)
    assert(!r.contractAddress && r.to && tx.to && isAddressEqual(to, r.to) && isAddressEqual(to, tx.to))
  else assert(!r.to && !tx.to && r.contractAddress && created === getAddress(r.contractAddress))
  return {
    kind,
    hash,
    from,
    to: to ?? null,
    created,
    block: String(r.blockNumber),
    blockHash: block.hash,
    nonce,
    gasUsed: String(r.gasUsed),
    gasPrice: String(r.effectiveGasPrice),
    inputHash: keccak256(data),
    time: Number(block.timestamp),
  }
}
