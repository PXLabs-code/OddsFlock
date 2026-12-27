import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { gunzipSync, gzipSync } from 'node:zlib'
import type { Address } from 'viem'
import type { Report } from './agent'
import type { Execution } from './sign'
import type { Entry } from '../../tests/v3-harness/envelope'

export const archiveName = 'v3-anvil.ndjson.gz'
export const summaryName = 'v3-summary.json'
const scheme = 'PredictX / Anvil 31337 / 1'
export type Header = {
  chainId: 31337
  genesis: number
  signer: Address
  deployer: Address
  oracle: Address
  markets: Address
  createdAt: string
  elapsedMs: number
  reports: Report[]
  requests: Record<string, number>
}

export type Archive = { header: Header; deployments: Entry[]; entries: Execution[] }
export function compress(data: Archive) {
  const text =
    [{ scheme, ...data.header }, ...data.deployments, ...data.entries]
      .map((x) => JSON.stringify(x))
      .join('\n') + '\n'
  return gzipSync(text, { level: 9 })
}
export function readArchive(path: string) {
  const meta = statSync(path)
  assert(meta.isFile() && meta.size < 2_000_000)
  const buffer = readFileSync(path)
  assert(buffer.byteLength < 2_000_000)
  const text = gunzipSync(buffer, { maxOutputLength: 5_000_000 }).toString('utf8').trimEnd()
  const [{ scheme: actual, ...header }, oracle, market, ...entries] = text
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(actual, scheme)
  return { buffer, data: { header, deployments: [oracle, market], entries } as Archive }
}
export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
