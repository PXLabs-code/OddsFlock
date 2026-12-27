// Local, ephemeral Vibenet rehearsal account. Never accept a user key, chain,
// RPC or amount from the shell. Only the fixed call flows import this file.
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { isAddressEqual, keccak256, recoverTransactionAddress, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { client, confirmed, original, progress, readOnly } from './network'
import type { RecordTx } from './plan'

const publicCap = 45_000_000_000_000_000n
async function proceed(stage: string, command: string) {
  if (!process.stdin.isTTY) throw Error('Manual recovery required for ' + stage)
  const control = createInterface({ input: process.stdin, terminal: false })
  try {
    progress({
      stage,
      command,
      action:
        'Confirm the displayed step only. An uncertain send is never retried. Type stop to discard the test account.',
    })
    for await (const line of control) {
      if (line.trim() === command) return
      if (line.trim() === 'stop') break
    }
  } finally {
    control.close()
  }
  throw Error('Stopped')
}
export async function guardedRead<T>(stage: string, work: () => Promise<T>) {
  for (;;) {
    try {
      return await readOnly(stage, work)
    } catch {
      await proceed(stage, 'retry-read')
    }
  }
}

export function ephemeral() {
  const user = privateKeyToAccount(generatePrivateKey())
  const from = user.address
  let reserved = false,
    enabled = false,
    pending = false,
    billed = 0n
  const records: RecordTx[] = []
  async function once(minimum: bigint) {
    assert(!reserved && !enabled && minimum > 0n && minimum <= publicCap)
    await readOnly('chain binding', original)
    assert.equal(await client.getTransactionCount({ address: from, blockTag: 'pending' }), 0)
    assert.equal(await client.getBalance({ address: from }), 0n)
    assert(!(await client.getCode({ address: from })))
    reserved = true
    let accepted = false
    try {
      const r = await fetch('https://api.vibes.base.org/api/vibenet/faucet/drip', {
        method: 'POST',
        body: JSON.stringify({ address: from }),
        headers: { 'content-type': 'application/json' },
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: AbortSignal.timeout(25000),
      })
      accepted = r.ok
      await r.body?.cancel()
    } catch {}
    progress({ stage: 'one Vibenet test faucet request', from, accepted })
    await guardedRead('balance only', async () => {
      const wei = await client.getBalance({ address: from })
      progress({ from, wei })
      assert(wei >= minimum)
    })
    enabled = true
  }
  async function send(kind: string, data: Hex, to?: Address): Promise<RecordTx> {
    assert(enabled && !pending && data.length > 8 && /^0x[0-9a-f]+$/i.test(data))
    pending = true
    const nonce = records.length
    const { raw, expected } = await guardedRead('unsent ' + kind, async () => {
      const block = await original()
      const tx = { to, value: 0n, data, nonce }
      const [estimate, price, count, balance] = await Promise.all([
        client.estimateGas({ ...tx, account: from }),
        client.getGasPrice(),
        client.getTransactionCount({ address: from, blockTag: 'pending' }),
        client.getBalance({ address: from }),
      ])
      const gas = (estimate * 110n) / 100n + 4000n,
        maxPriorityFeePerGas = 1_000_000n,
        maxFeePerGas = price * 2n + maxPriorityFeePerGas
      progress({ kind, nonce, estimate, gas, maxFeePerGas, billed })
      assert(
        gas <= block.gasLimit &&
          gas <= 6_000_000n &&
          maxFeePerGas <= 4_000_000_000n &&
          price > 0n &&
          count === nonce,
      )
      assert(gas * maxFeePerGas <= balance && billed + gas * maxFeePerGas <= publicCap)
      const raw = await user.signTransaction({
        ...tx,
        chainId: 84538453,
        type: 'eip1559',
        gas,
        maxFeePerGas,
        maxPriorityFeePerGas,
      })
      assert(
        raw.startsWith('0x02') &&
          isAddressEqual(
            await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` }),
            from,
          ),
      )
      return { raw, expected: keccak256(raw) }
    })
    progress({ kind, from, nonce, expected, action: 'submit once' })
    let acknowledged = false
    try {
      acknowledged =
        (await client.request({ method: 'eth_sendRawTransaction', params: [raw] }, { retryCount: 0 })) ===
        expected
    } catch {}
    if (!acknowledged)
      progress({ kind, hash: expected, notice: 'Submission uncertain. Looking up this exact hash.' })
    await delay(1800)
    const rec = await guardedRead('check ' + kind, () => confirmed(kind, expected, from, nonce, to, data))
    billed += BigInt(rec.gasUsed) * BigInt(rec.gasPrice)
    records.push(rec)
    pending = false
    progress({ kind, hash: expected, block: rec.block, gas: rec.gasUsed, billed })
    if (!acknowledged) await proceed('confirmed, continue to the following step', 'resume')
    return rec
  }
  return Object.freeze({ from, once, send })
}
