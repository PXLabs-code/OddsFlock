import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  getAddress,
  keccak256,
  parseEventLogs,
  type Address,
  type Hex,
  type LocalAccount,
  type TransactionReceipt,
} from 'viem'
import { abi } from '../../src/v3/contract'
import { gasCredit, localChainId, type LocalClient } from '../../tests/v3-harness/anvil'
import { callGas, maxGasPrice } from '../../tests/v3-harness/envelope'
import { signedInput, stamp } from '../v31-replay/archive'
import { sendRawTransactionSync } from 'viem/actions'
import { deploymentGas } from '../v31-replay/plan'
import { stable, type Accounts } from './accounting'

export type Command = { kind: Operation; owner: LocalAccount; data: Hex; to?: Address; id?: bigint }
type Operation = 'deployments' | 'faucets' | 'buys' | 'sells' | 'settled' | 'claims'
export function checkEvents(
  r: TransactionReceipt,
  name: 'Faucet' | 'Resolved' | 'Traded' | 'Claimed',
  args: object,
  from: Address,
  to: Address,
  value: bigint,
) {
  assert(r.to && r.logs.length === 2)
  for (const [i, l] of r.logs.entries()) {
    assert.equal(getAddress(l.address), getAddress(r.to))
    assert.equal(l.logIndex, 2 * r.transactionIndex + i)
    assert.equal(l.transactionHash, r.transactionHash)
    assert.equal(l.blockHash, r.blockHash)
    assert(!l.removed)
  }
  const logs = parseEventLogs({ abi, logs: r.logs, strict: true })
  assert.equal(logs.length, 2)
  assert.deepEqual(logs.find((e) => e.eventName === name)?.args, args)
  assert.deepEqual(logs.find((e) => e.eventName === 'Transfer')?.args, { from, to, value })
}
export function track(client: LocalClient, owners: LocalAccount[], start: number, verbose: boolean) {
  const hashes = new Set<Hex>()
  const processed = new Map<string, Operation>()
  let submitted = 0
  const fees = new Map<Address, bigint>()
  const nonces = new Map<Address, number>()
  const digester = createHash('sha256')
  const counts = { deployments: 0, faucets: 0, buys: 0, sells: 0, settled: 0, claims: 0 }
  let lastBlock = 0n
  async function prepare({ kind, owner, data, to, id }: Command) {
    const from = owner.address
    assert(owners.includes(owner))
    const nonce = nonces.get(from) ?? 0
    const gas = to ? callGas : deploymentGas
    const spent = fees.get(from) ?? 0n
    assert(spent + gas * maxGasPrice <= gasCredit)
    const key =
      kind === 'deployments'
        ? 'create/' + nonce
        : kind === 'settled'
          ? [to, kind, id].join('/')
          : ['buys', 'sells'].includes(kind)
            ? [to, from, 'trade', id].join('/')
            : [to, from, kind, id].join('/')
    assert(!processed.has(key), 'duplicate operation')
    const raw = await owner.signTransaction({
      type: 'eip1559',
      chainId: localChainId,
      nonce,
      to,
      data,
      value: 0n,
      gas,
      maxFeePerGas: maxGasPrice,
      maxPriorityFeePerGas: 1n,
    })
    assert.equal(signedInput(raw, to, nonce), data)
    return { kind, raw, from, to, gas, key, nonce, spent }
  }
  type Prepared = Awaited<ReturnType<typeof prepare>>
  function accept(
    { kind, raw, from, to, gas, key, nonce, spent }: Prepared,
    r: TransactionReceipt,
    index: number,
  ) {
    assert.equal(r.transactionHash, keccak256(raw))
    assert.equal(getAddress(r.from), from)
    assert.equal(r.to ? getAddress(r.to) : undefined, to)
    assert.equal(r.transactionIndex, index)
    assert(
      r.status === 'success' && r.gasUsed > 0n && r.gasUsed <= gas && r.effectiveGasPrice <= maxGasPrice,
    )
    assert.equal(r.blockNumber, lastBlock + 1n)
    assert(!hashes.has(r.transactionHash))
    hashes.add(r.transactionHash)
    processed.set(key, kind)
    nonces.set(from, nonce + 1)
    fees.set(from, spent + r.gasUsed * r.effectiveGasPrice)
    counts[kind]++
    const { logsHash } = stamp(r, raw)
    digester.update(
      stable([
        kind,
        r.transactionHash,
        r.blockNumber,
        r.blockHash,
        r.from,
        r.to,
        r.contractAddress,
        r.gasUsed,
        r.effectiveGasPrice,
        logsHash,
      ]) + '\n',
    )
    if (verbose && hashes.size % 1000 === 0)
      console.log(
        JSON.stringify({
          signed: hashes.size,
          ...counts,
          elapsedMs: Math.round(performance.now() - start),
        }),
      )
    return r
  }
  async function submit(kind: Operation, owner: LocalAccount, data: Hex, to?: Address, id?: bigint) {
    const p = await prepare({ kind, owner, data, to, id })
    submitted++
    const receipt = await sendRawTransactionSync(client, {
      serializedTransaction: p.raw,
      throwOnReceiptRevert: true,
    })
    accept(p, receipt, 0)
    lastBlock++
    return receipt
  }
  // Mine one block for an ordered queue of five independently signed orders
  // or claims. Check every transaction, receipt, event and gas debit separately.
  async function batch(commands: Command[]) {
    assert.equal(commands.length, 5)
    assert.equal(new Set(commands.map((c) => c.owner.address)).size, 5)
    const signed = await Promise.all(commands.map(prepare))
    for (const p of signed) {
      submitted++
      assert.equal(await client.sendRawTransaction({ serializedTransaction: p.raw }), keccak256(p.raw))
    }
    await client.mine({ blocks: 1 })
    const receipts = await client.getBlockReceipts({ blockNumber: lastBlock + 1n })
    assert.equal(receipts.length, signed.length)
    for (const [i, p] of signed.entries()) {
      assert.equal(receipts[i].blockHash, receipts[0].blockHash)
      accept(p, receipts[i], i)
    }
    lastBlock++
    return receipts
  }
  return {
    submit,
    batch,
    blocks: () => Number(lastBlock),
    signed: () => hashes.size,
    skipBlock: () => {
      lastBlock++
    },
    async reconcile(m: Accounts['metrics']) {
      assert.equal(hashes.size, m.signed)
      assert.equal(processed.size, m.signed)
      for (const [k, v] of Object.entries(counts)) assert.equal(m[k as Operation], v)
      assert.equal((await client.getBlock()).number, lastBlock)
      for (const { address } of owners) {
        assert.equal(await client.getTransactionCount({ address }), nonces.get(address))
        assert.equal(await client.getBalance({ address }), gasCredit - fees.get(address)!)
      }
      const unique = (...names: Operation[]) =>
        Array.from(processed.values()).filter((k) => names.includes(k)).length
      return {
        failed: submitted - hashes.size,
        duplicateTrades: counts.buys + counts.sells - unique('buys', 'sells'),
        duplicateSettlements: counts.settled - unique('settled'),
        duplicateClaims: counts.claims - unique('claims'),
        receiptsSha256: digester.digest('hex'),
        gasPaidWei: String([...fees.values()].reduce((s, v) => s + v, 0n)),
      }
    },
  }
}
