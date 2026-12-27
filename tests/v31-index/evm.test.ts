import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { encodeFunctionData, keccak256, zeroHash } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { startFixture } from '../v3-harness/fixture'
import { closesAt } from '../v3-harness/ledger'
import { abi } from '../../src/v3/contract'
import { V3Reader } from '../../src/v3/reader'
import { verifyProof } from '../../src/v3/oracle'
import { Journal, review, type RecordTx } from '../../scripts/v31-keeper/journal'
import { Control } from '../../scripts/v31-keeper/control'
import { writeReports } from '../../scripts/v31-keeper/report'
import { inventory } from '../../scripts/v31-keeper/engine'
import { jobKey, unix, type Target } from '../../scripts/v31-keeper/policy'
import { keeperReceipts, reviewedReceipt } from '../../scripts/v31-index/verify'
import { dedupe } from '../../scripts/v31-index/build'

test('loopback evidence is verified by actual receipt blocks, failed calls and pending gaps stay distinct', async (t) => {
  const fixture = await startFixture()
  t.after(() => fixture.stop())
  const { client, network: net, origin } = fixture
  assert.equal(net.chainId, 31337)
  const original = globalThis.fetch
  const calls: { method: string; params?: string[] }[] = []
  let measure = false,
    requests = 0
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(url.origin, net.rpc)
    if (measure) {
      const body = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined)
      assert.equal(typeof body, 'string')
      const methods = JSON.parse(String(body))
      calls.push(...(Array.isArray(methods) ? methods : [methods]))
      requests++
    }
    return original(input, init)
  })
  await client.removeBlockTimestampInterval()
  await client.setNextBlockTimestamp({ timestamp: BigInt(closesAt + 660) })
  await client.mine({ blocks: 1 })
  await client.setBlockTimestampInterval({ interval: 1 })
  const dir = mkdtempSync(join(tmpdir(), 'px-index-'))
  const db = new Journal(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctl = new Control(db, unix() + 90, new AbortController().signal, () => {})
  const target: Target = { slug: 'local', net, origin, ids: [1, 2, 3, 4, 5, 6, 7] }
  const account = privateKeyToAccount(generatePrivateKey())
  await fixture.fund(account.address)
  const proof = await fixture.proof(1)
  const obs = await verifyProof(net, 'BTC', closesAt, proof)
  for (const id of [1, 2, 3, 4, 5, 6]) {
    const failed = id === 6
    const reader = await V3Reader.open(net)
    const m = await reader.market(id)
    const data = failed
      ? encodeFunctionData({ abi, functionName: 'voidMarket', args: [BigInt(id)] })
      : encodeFunctionData({ abi, functionName: 'settle', args: [BigInt(id), id === 1 ? proof : '0x'] })
    const tx = {
      type: 'eip1559' as const,
      nonce: id - 1,
      to: net.address,
      data,
      value: 0n,
      chainId: 31337,
      gas: 300000n,
      maxFeePerGas: 2000000000n,
      maxPriorityFeePerGas: 1000000n,
    }
    const raw = await account.signTransaction(tx)
    const hash = keccak256(raw)
    const record: RecordTx = {
      job: jobKey({ target, id }),
      hash,
      sender: account.address,
      nonce: tx.nonce,
      inputHash: keccak256(data),
      action: failed ? 'voidMarket' : 'settle',
      result: failed ? 'VOID' : BigInt(obs.priceE8) >= BigInt(m.targetE8) ? 'YES' : 'NO',
      priceE8: failed ? '0' : obs.priceE8,
      proofHash: failed ? zeroHash : keccak256(proof),
      sourceMarketId: failed ? 0 : 1,
      gas: String(tx.gas),
      maxFeePerGas: String(tx.maxFeePerGas),
      maxPriorityFeePerGas: String(tx.maxPriorityFeePerGas),
      plannedBlock: reader.header.block.height,
    }
    db.reserve(record)
    assert.equal(await client.sendRawTransaction({ serializedTransaction: raw }), hash)
    const included = await client.waitForTransactionReceipt({
      hash,
      timeout: 6500,
      checkReplacement: false,
    })
    assert.equal(included.status, failed ? 'reverted' : 'success')
    await client.mine({ blocks: 1 })
    db.finish(record, {
      status: failed ? 'failed' : 'confirmed',
      block: String(included.blockNumber),
      blockHash: included.blockHash,
      paid: String(included.effectiveGasPrice * included.gasUsed),
    })
  }
  const completed = { ...target, ids: [1, 2, 3, 4, 5] }
  const names = writeReports(completed, await inventory(completed), ctl)
  assert.equal(names.length, 1)
  const path = join(dir, 'reports', names[0])
  measure = true
  const rows = await keeperReceipts(path, completed)
  measure = false
  // One verified deployment per group. Every receipt and transaction is
  // still fetched individually, with a separate second inclusion read.
  const count = (method: string) => calls.filter((c) => c.method === method).length
  assert.equal(count('eth_chainId'), 1)
  assert.equal(count('eth_getCode'), 2)
  assert.equal(count('eth_getTransactionByHash'), 5)
  assert.equal(count('eth_getTransactionReceipt'), 5)
  assert.equal(
    calls.filter((c) => c.method === 'eth_getBlockByNumber' && c.params?.[0] === 'latest').length,
    1,
  )
  for (const row of rows) {
    const height = '0x' + BigInt(row.block).toString(16)
    assert.equal(
      calls.filter((c) => c.method === 'eth_getBlockByNumber' && c.params?.[0] === height).length,
      2,
    )
  }
  t.diagnostic(
    'Five-receipt verified group used ' +
      calls.length +
      ' JSON-RPC methods in ' +
      requests +
      ' loopback HTTP requests.',
  )
  assert(calls.length <= 50)
  assert.equal(rows.length, 5)
  assert.equal(rows[0].time, closesAt + 661)
  assert.equal(rows[1].time, closesAt + 663)
  assert.equal(rows[0].proofHash, rows[1].proofHash)
  assert.equal(rows[1].sourceMarketId, 1)
  const events = review(dir, [target]).map((r) => JSON.parse(JSON.stringify({ event: 'history', ...r })))
  const history = await Promise.all(events.map((r) => reviewedReceipt(r, target)))
  assert.deepEqual(history.slice(0, 5), rows)
  assert.equal(history[5]?.result, null)
  assert.equal(history[6], undefined)
  assert.equal(dedupe([...rows, history[0]!, history[1]!, history[5]!]).length, 6)
  events[5].receipt.status = 'confirmed'
  await assert.rejects(reviewedReceipt(events[5], target), /INDEX_HISTORY_MISMATCH/)
  await assert.rejects(keeperReceipts(path), /UNSUPPORTED_DEPLOYMENT/)
  const tampered = JSON.parse(readFileSync(path, 'utf8'))
  tampered.markets[0].tx.block = String(Number(tampered.markets[0].tx.block) + 1)
  const bad = join(dir, 'wrong-block.json')
  writeFileSync(bad, JSON.stringify(tampered))
  await assert.rejects(keeperReceipts(bad, completed), /REPORT_MISMATCH/)
  const abort = new AbortController()
  abort.abort(new Error('STOP_READING'))
  await assert.rejects(keeperReceipts(path, completed, abort.signal), /STOP_READING/)
})
