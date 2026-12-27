import assert from 'node:assert/strict'
import {
  type Address,
  type Hex,
  type Hash,
  type TransactionReceipt,
  parseTransaction,
  getAddress,
  keccak256,
} from 'viem'
import { type LocalClient, localChainId } from './anvil'

export const maxGasPrice = 2_000_000_000n
export const callGas = 600_000n
export type Entry = {
  raw: Hex
  hash: Hash
  blockHash: Hash
  block: number
  gasUsed: string
  from: Address
}

export function validateEnvelope(raw: Hex, to: Address | undefined, ceiling: bigint) {
  const tx = parseTransaction(raw)
  assert.equal(tx.chainId, localChainId)
  assert.equal(tx.type, 'eip1559')
  assert(tx.r && tx.s && (tx.yParity === 0 || tx.yParity === 1), 'Missing signature')
  assert(tx.data && tx.data !== '0x')
  assert.equal(tx.to?.toLowerCase(), to?.toLowerCase())
  assert.equal(tx.value ?? 0n, 0n)
  assert(tx.gas && tx.gas > 0n && tx.gas <= ceiling)
  assert.equal(tx.maxFeePerGas, maxGasPrice)
  assert.equal(tx.maxPriorityFeePerGas, 1n)
  assert.equal(tx.accessList?.length ?? 0, 0)
  return tx.data
}
export async function post(client: LocalClient, raw: Hex, from: Address) {
  const hash = await client.sendRawTransaction({ serializedTransaction: raw })
  assert.equal(hash, keccak256(raw))
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 10000 })
  const entry = record(receipt, raw)
  assert.equal(entry.from, from)
  return { entry, receipt }
}
function record(r: TransactionReceipt, raw: Hex): Entry {
  assert.equal(r.status, 'success')
  assert.equal(r.transactionIndex, 0)
  assert.equal(r.transactionHash, keccak256(raw))
  return {
    raw,
    hash: r.transactionHash,
    blockHash: r.blockHash,
    block: Number(r.blockNumber),
    gasUsed: r.gasUsed.toString(),
    from: getAddress(r.from),
  }
}
