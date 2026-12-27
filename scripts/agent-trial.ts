/**
 * Interactive V3 integration drill. One isolated chain and one ephemeral account per process.
 * Example: node --import tsx scripts/agent-trial.ts delta
 * No URL, network, wallet, price, contract, proof, token approval or signature can be passed in.
 */
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { writeFile, mkdir } from 'node:fs/promises'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { keccak256 } from 'viem'
import {
  createV3Client,
  verifyV3Intent,
  preflightV3,
  inspectV3Receipt,
  type V3Intent,
  type V3Side,
  type V3Receipt,
} from '../packages/agent-client/v3'
import { startFixture } from '../tests/v3-harness/fixture'
import { callGas, maxGasPrice, post, validateEnvelope } from '../tests/v3-harness/envelope'
import { oracleOpen } from '../tests/v3-oracle-fixture'
import { assertLocal } from '../tests/v3-harness/anvil'
import { dollarsE8 } from '../src/v3/protocol'

async function run() {
  const id = process.argv[2] || 'demo'
  assert(/^[a-z][a-z0-9-]{0,22}$/.test(id) && process.argv.length <= 3)
  const startedAt = new Date().toISOString(),
    start = performance.now()
  const elapsed = () => Math.ceil(performance.now() - start)
  const fixture = await startFixture()
  const { network, client, origin } = fixture
  let commands: import('node:readline').Interface | undefined
  try {
    const account = privateKeyToAccount(generatePrivateKey()),
      from = account.address
    await fixture.fund(from)
    const api = createV3Client({ origin, network })
    const receipts: V3Receipt[] = []
    const timeline: { command: string; elapsedMs: number }[] = []
    const book = await api.markets({ status: 'open' })
    const firstReadMs = elapsed()
    assert.equal(book.markets.length, 20)
    assert.equal(network.chainId, 31337)
    const report = (v: unknown) => console.log(JSON.stringify(v))
    report({
      id,
      mode: 'Isolated Anvil · historical · 1 pxUSDC = 1,000,000 micro · ETH value forbidden',
      firstReadMs,
      from,
      marketCount: book.markets.length,
      assets: oracleOpen
        .filter((o) => book.markets.some((m) => m.asset === o.asset))
        .map((o) => ({
          asset: o.asset,
          earlierCloseUSD: dollarsE8(o.priceE8),
          thresholdsUSD: book.markets
            .filter((m) => m.asset === o.asset)
            .map((m) => [m.marketId, dollarsE8(m.targetE8)]),
        })),
      yesBps: book.markets[0].yesBps,
      commands: [
        'faucet',
        'quote <id> <YES|NO> <shares 2..1000>',
        'buy',
        'sell <shares, leave at least one>',
        'settle',
        'claim',
        'done',
      ],
    })
    let firstBuyMs = 0
    let selection: { marketId: number; side: V3Side; shares: number; expectedMicro: string } | undefined
    let advanced = false
    const send = async (intent: V3Intent) => {
      assert.equal(intent.from, from)
      const plan = await api.prepare(intent)
      assert.equal(plan.broadcast, false)
      const approved = verifyV3Intent(intent, plan, network)
      assert.equal(approved.value, '0x0')
      if ('limitMicro' in intent)
        assert(BigInt(intent.limitMicro) <= 1_000_000_000n && intent.limitMicro === intent.expectedMicro)
      const { transaction } = await preflightV3(intent, plan, network)
      assert.deepEqual(approved, transaction)
      assert(BigInt(plan.gasUnits) < callGas && BigInt(plan.gasPriceWei) <= maxGasPrice)
      await assertLocal(client)
      assert.equal(network.address, transaction.to)
      const raw = await account.signTransaction({
        type: 'eip1559',
        chainId: 31337,
        nonce: receipts.length,
        to: network.address,
        value: 0n,
        data: approved.data,
        gas: callGas,
        maxFeePerGas: maxGasPrice,
        maxPriorityFeePerGas: 1n,
      })
      assert.equal(validateEnvelope(raw, network.address, callGas), approved.data)
      const { entry } = await post(client, raw, from)
      const [receipt, direct] = await Promise.all([
        api.receipt({ hash: entry.hash }),
        inspectV3Receipt(entry.hash, network),
      ])
      assert.deepEqual(receipt, direct)
      assert.deepEqual(
        [receipt.status, receipt.action, receipt.from, receipt.inputHash],
        ['confirmed', intent.action, from, keccak256(approved.data)],
      )
      assert.equal(receipt.inclusion.hash, entry.blockHash)
      receipts.push(receipt)
      const wallet = await api.portfolio({ from, marketId: selection?.marketId ?? 1 })
      report({
        action: intent.action,
        hash: receipt.hash,
        status: receipt.status,
        elapsedMs: elapsed(),
        result: receipt.result,
        priceE8: receipt.priceE8,
        amountMicro: receipt.amountMicro,
        balanceMicro: wallet.balanceMicro,
        position: wallet.positions[0],
      })
    }
    commands = createInterface({ input: process.stdin, terminal: false })
    for await (const line of commands) {
      const words = line.trim().split(/\s+/)
      const [cmd, a, b, c] = words
      if (cmd === 'exit') break
      if (words.length === 1 && cmd === 'faucet' && !receipts.length)
        await send({ action: 'faucet', from })
      else if (
        cmd === 'quote' &&
        words.length === 4 &&
        receipts.length === 1 &&
        ['YES', 'NO'].includes(b) &&
        /^[1-9]\d?$/.test(a) &&
        /^[1-9]\d{0,3}$/.test(c) &&
        +c <= 1000 &&
        +c >= 2 &&
        +a <= 20
      ) {
        const quote = await api.quote({ marketId: +a, side: b as V3Side, shares: +c, action: 'buy' })
        selection = {
          marketId: quote.marketId,
          side: quote.side,
          shares: quote.shares,
          expectedMicro: quote.amountMicro,
        }
        report({
          ...selection,
          asset: book.markets[+a - 1].asset,
          winningMicro: quote.winningMicro,
          elapsedMs: elapsed(),
        })
      } else if (cmd === 'buy' && words.length === 1 && selection && receipts.length === 1) {
        await send({
          ...selection,
          from,
          action: 'buy',
          limitMicro: selection.expectedMicro,
          expectedNonce: '0',
        })
        firstBuyMs = elapsed()
      } else if (
        cmd === 'sell' &&
        words.length === 2 &&
        selection &&
        receipts.length === 2 &&
        /^[1-9]\d{0,2}$/.test(a) &&
        +a < selection.shares
      ) {
        const order = {
          action: 'sell',
          marketId: selection.marketId,
          side: selection.side,
          shares: +a,
        } as const
        const q = await api.quote(order)
        await send({
          ...order,
          from,
          expectedMicro: q.amountMicro,
          limitMicro: q.amountMicro,
          expectedNonce: '1',
        })
      } else if (
        cmd === 'settle' &&
        words.length === 1 &&
        selection &&
        receipts.length === 3 &&
        !advanced
      ) {
        advanced = true
        await fixture.closeTrading()
        const marketId = selection.marketId,
          evidence = await api.oracle({ marketId })
        assert(evidence.state === 'ready' && evidence.proof)
        await send({ action: 'settle', from, marketId, proof: evidence.proof })
      } else if (cmd === 'claim' && words.length === 1 && selection && receipts.length === 4)
        await send({ action: 'claim', from, marketId: selection.marketId })
      else if (cmd === 'done' && words.length === 1 && receipts.length === 5) {
        const record = {
          id,
          mode: 'Anvil 31337 • isolated historical replay',
          startedAt,
          firstReadMs,
          firstBuyMs,
          elapsedMs: elapsed(),
          contract: network.address,
          oracle: network.oracle,
          signer: network.signer,
          from,
          selection,
          timeline,
          receipts,
        }
        await mkdir('docs/evidence', { recursive: true })
        const output = 'docs/evidence/agent-' + id + '.json'
        await writeFile(output, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' })
        report({ firstReadMs, firstBuyMs, elapsedMs: record.elapsedMs, allConfirmed: true, output })
        return
      } else {
        report({ invalidCommand: true, completed: receipts.length })
        continue
      }
      timeline.push({ command: line.trim(), elapsedMs: elapsed() })
    }
    throw new Error('The trial was not completed.')
  } finally {
    commands?.close()
    await fixture.stop()
  }
}
run().catch((error) => {
  console.error(error instanceof Error ? error.message.slice(0, 170) : 'Trial failed')
  process.exitCode = 1
})
