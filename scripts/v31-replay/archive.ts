import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  getAddress,
  keccak256,
  parseTransaction,
  type Address,
  type Hash,
  type Hex,
  type TransactionReceipt,
} from 'viem'
import { validateEnvelope, callGas, maxGasPrice } from '../../tests/v3-harness/envelope'
import type { LocalClient } from '../../tests/v3-harness/anvil'
import { deploymentGas, type Mode } from './plan'

export const archiveName = 'v31-anvil.ndjson.gz'
export const boardName = 'v31-board.json'
export const detailsName = 'v31-details.json'
export const scheme = 'PredictX isolated V3.1 / 1'
export type Header = {
  scheme: typeof scheme
  mode: Mode
  chainId: 31337
  genesis: number
  settleTime: number
  createdAt: string
  elapsedMs: number
  deployer: Address
  signer: Address
  wallets: Address[]
}
export type Operation = 'deploy' | 'faucet' | 'buy' | 'sell' | 'settle' | 'claim'
export type Entry = {
  action: Operation
  raw: Hex
  from: Address
  hash: Hash
  block: number
  blockHash: Hash
  gasUsed: string
  gasPriceWei: string
  logsHash: Hash
  index?: number
  amount?: string
  poolBps?: number
  yesBps?: number
  forecastSig?: Hex
}
export type Archive = { header: Header; rows: Entry[] }
export function compress(a: Archive) {
  return gzipSync([a.header, ...a.rows].map((x) => JSON.stringify(x)).join('\n') + '\n', { level: 9 })
}
export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
export function readArchive(file: string) {
  const meta = statSync(file)
  assert(meta.isFile() && meta.size < 16 * 1024 * 1024)
  const bytes = readFileSync(file)
  const [header, ...rows] = gunzipSync(bytes, { maxOutputLength: 36 * 1024 * 1024 })
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((row) => JSON.parse(row))
  assert.deepEqual(Object.keys(header).sort(), [
    'chainId',
    'createdAt',
    'deployer',
    'elapsedMs',
    'genesis',
    'mode',
    'scheme',
    'settleTime',
    'signer',
    'wallets',
  ])
  assert.equal(header.scheme, scheme)
  return { bytes, data: { header, rows } as Archive }
}
export function signedInput(raw: Hex, to: Address | undefined, nonce: number) {
  const gas = to ? callGas : deploymentGas
  assert(raw.length <= (to ? 2100 : 72000))
  const input = validateEnvelope(raw, to, gas)
  const tx = parseTransaction(raw)
  assert.equal(tx.nonce, nonce)
  assert.equal(tx.gas, gas)
  return input
}
export async function send(client: LocalClient, raw: Hex, from: Address, to: Address | undefined) {
  const hash = await client.sendRawTransaction({ serializedTransaction: raw })
  assert.equal(hash, keccak256(raw))
  const r = await client.waitForTransactionReceipt({ hash, timeout: 10000 })
  assert(r.status === 'success' && r.gasUsed > 0n && r.effectiveGasPrice <= maxGasPrice)
  assert.equal(r.transactionHash, hash)
  assert.equal(r.transactionIndex, 0)
  assert.equal(getAddress(r.from), from)
  assert.equal(r.to ? getAddress(r.to) : undefined, to)
  return r
}
export function stamp(r: TransactionReceipt, raw: Hex) {
  const logs = r.logs.map(({ address, topics, data }) => [address.toLowerCase(), topics, data])
  return {
    raw,
    from: getAddress(r.from),
    hash: r.transactionHash,
    block: Number(r.blockNumber),
    blockHash: r.blockHash,
    gasUsed: String(r.gasUsed),
    gasPriceWei: String(r.effectiveGasPrice),
    logsHash: ('0x' + sha256(JSON.stringify(logs))) as Hash,
  }
}
export function fail(e: unknown) {
  const at =
    e instanceof Error ? e.stack?.split('\n').find((s) => /v31-replay\/.+\.ts:\d+:\d+/.test(s)) : ''
  console.error(
    String(e)
      .replace(/0x[a-f0-9]{40,}/gi, '[hex]')
      .slice(0, 240),
    at?.trim() ?? '',
  )
  process.exitCode = 1
}
