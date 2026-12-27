// Reuse the actual release plan, calldata, fee checks and log decoder on a
// disposable 31337 VM only. This test never imports a public network client.
// The in-memory report is an exercise of the release schema, never a publication.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BaseError,
  ContractFunctionRevertedError,
  getAddress,
  getContract,
  keccak256,
  zeroAddress,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { assertLocal, spawnChain } from '../v3-harness/anvil'
import { fastAbi, oracleAbi } from '../../scripts/v32-contracts/artifacts'
import { fixtureFastPrices, signFastPrices } from '../../scripts/v32-oracle'
import {
  createReport,
  sequence,
  nextCall,
  record,
  scope,
  walletNonce,
  expectedBalance,
  bankroll,
  ownerMint,
} from '../../scripts/v32-run/plan'
import { checkEvents } from '../../scripts/v32-run/events'
import { checkDeadline, fees } from '../../scripts/v32-run/safety'
import type { FastReceipt } from '../../src/v32/model'

test('the release sequence runs once on local Anvil with all 21 receipts decoded and six denials confirmed', async (t) => {
  const start = Date.UTC(2027, 0, 1) / 1000
  const chain = await spawnChain(start)
  t.after(() => chain.stop())
  const { client } = chain
  await assertLocal(client)
  const [owner, agent, reporter] = Array.from({ length: 3 }, () =>
    privateKeyToAccount(generatePrivateKey()),
  )
  for (const account of [owner, agent]) await chain.fund(account.address)
  const bootstrap = fixtureFastPrices(start - 180, [4_901_234_567_891n, 153_219_876_543n])
  let report = createReport(owner.address, agent.address, reporter.address, bootstrap, start, start + 300)
  const abi = fastAbi
  const { read } = getContract({ abi, address: report.market, client })
  for (const addr of [report.oracle, report.market, report.agent, report.operator, report.signer])
    assert.equal(addr, getAddress(addr))
  const nonces = new Map([
    [agent.address, 0],
    [owner.address, 0],
  ])
  let denied = 0
  for (const step of sequence) {
    const { kind, round } = step
    if (kind === 'settle') {
      const row = report.rounds[round - 1]
      await chain.advance(row.eligibleAt)
      const rows = fixtureFastPrices(row.closesAt, [
        4_934_067_596_107n + BigInt(round) * 29_374_921_120n,
        151_387_941_105n + BigInt(round) * 2_082_496_107n,
      ])
      row.proof = await signFastPrices({ ...scope(report, row), chainId: 31337 }, rows, reporter)
    }
    const call = nextCall(report)
    assert.equal(call.kind, kind)
    assert.equal(call.round, round)
    const who = kind === 'buy' || kind === 'sell' ? agent : owner
    assert.equal(who.address, call.from)
    assert.equal(call.nonce, nonces.get(who.address))
    await assertLocal(client)
    if (kind === 'grant' || kind === 'sell') {
      const first = kind === 'grant'
      const expected = first ? 'Access' : 'Cap'
      await assert.rejects(
        client.simulateContract({
          address: report.market,
          abi,
          account: agent.address,
          functionName: 'trade',
          args: [report.operator, BigInt(round), 1n, 1n, true, 1n, walletNonce(round, kind)],
        }),
        (error: unknown) => {
          const cause =
            error instanceof BaseError
              ? error.walk((e) => e instanceof ContractFunctionRevertedError)
              : null
          return cause instanceof ContractFunctionRevertedError && cause.data?.errorName === expected
        },
      )
      denied++
    }
    const block = await client.getBlock()
    checkDeadline(report, call, Number(block.timestamp))
    const args = { data: call.data, to: call.to, value: 0n }
    const quote = fees(
      {
        estimate: await client.estimateGas({ ...args, account: who.address }),
        price: 1_001_000_000n,
        nonce: await client.getTransactionCount({ address: who.address, blockTag: 'pending' }),
        blockGas: 6_000_000n,
        balance: await client.getBalance({ address: who.address }),
      },
      call.nonce,
      report.receipts,
    )
    const raw = await who.signTransaction({
      chainId: 31337,
      type: 'eip1559',
      nonce: call.nonce,
      ...args,
      ...quote,
    })
    const hash = await client.sendRawTransaction({ serializedTransaction: raw })
    assert.equal(hash, keccak256(raw))
    const rec = await client.waitForTransactionReceipt({ hash, timeout: 6000, checkReplacement: false })
    assert.equal(rec.status, 'success')
    assert(rec.gasUsed <= quote.gas)
    await client.mine({ blocks: 2 })
    const blockMined = await client.getBlock({ blockNumber: rec.blockNumber })
    const tx = await client.getTransaction({ hash })
    assert.equal(tx.chainId, 31337)
    assert.equal(tx.input, call.data)
    assert.equal(tx.nonce, call.nonce)
    assert.equal(tx.value, 0n)
    assert.equal(getAddress(tx.from), getAddress(rec.from))
    assert.equal(tx.to ? getAddress(tx.to) : null, rec.to ? getAddress(rec.to) : null)
    assert.equal(blockMined.transactions[rec.transactionIndex], hash)
    assert.equal(rec.blockHash, blockMined.hash)
    const item: FastReceipt = {
      kind,
      round,
      hash,
      nonce: tx.nonce,
      from: getAddress(rec.from),
      to: rec.to ? getAddress(rec.to) : null,
      created: rec.contractAddress ? getAddress(rec.contractAddress) : null,
      block: String(rec.blockNumber),
      blockHash: rec.blockHash,
      time: Number(blockMined.timestamp),
      gasUsed: String(rec.gasUsed),
      gasPrice: String(rec.effectiveGasPrice),
      inputHash: keccak256(tx.input),
    }
    const next = structuredClone(report)
    record(next, item)
    checkEvents(next, item, rec.logs)
    if (rec.logs.length) {
      assert.throws(() => checkEvents(next, item, rec.logs.slice(1)))
      assert.throws(() =>
        checkEvents(next, item, [{ ...rec.logs[0], removed: true }, ...rec.logs.slice(1)]),
      )
      assert.throws(() =>
        checkEvents(next, item, [{ ...rec.logs[0], address: zeroAddress }, ...rec.logs.slice(1)]),
      )
      if (rec.logs.length > 1) assert.throws(() => checkEvents(next, item, rec.logs.slice().reverse()))
    }
    assert.throws(() => record(structuredClone(report), { ...item, from: zeroAddress }))
    assert.throws(() => record(structuredClone(report), { ...item, nonce: call.nonce + 1 }))
    assert.throws(() => record(structuredClone(next), item))
    report = next
    nonces.set(who.address, call.nonce + 1)
    if (kind === 'oracle') {
      assert.equal(keccak256((await client.getCode({ address: report.oracle }))!), report.oracleCodeHash)
      const binding = getContract({ abi: oracleAbi, address: report.oracle, client })
      assert.equal(await binding.read.signer(), report.signer)
      assert.equal(await binding.read.network(), 31337n)
      continue
    }
    if (kind === 'deploy') {
      assert.equal(keccak256((await client.getCode({ address: report.market }))!), report.marketCodeHash)
      assert.equal(await read.operator(), report.operator)
      assert.equal(await read.oracle(), report.oracle)
      assert.equal(await read.network(), 31337n)
      assert.equal(await read.paused(), false)
      continue
    }
    const [supply, liquidity, balances, locked, free] = await Promise.all([
      read.totalSupply(),
      read.liquidity(),
      read.totalBalances(),
      read.collateral(),
      read.balanceOf([owner.address]),
    ])
    assert.equal(supply, bankroll + ownerMint)
    assert.equal(supply, liquidity + balances + locked)
    assert.equal(free, balances)
    assert.equal(free, expectedBalance(report))
    if (kind === 'claim' || kind === 'revoke') {
      const r = BigInt(round)
      const policy = await read.agents([report.operator])
      assert.deepEqual(policy, kind === 'claim' ? [agent.address, r, 0n] : [zeroAddress, 0n, 0n])
      assert.equal(await read.nonces([report.operator]), 3n * r + (kind === 'revoke' ? 1n : 0n))
      assert.equal(locked, 0n)
      for (let j = 1n; j <= r; j++) {
        const row = report.rounds[Number(j) - 1]
        assert(row.proof && row.btcAnchorE8 && row.ethAnchorE8 && row.resultYesMask != null)
        assert.deepEqual(await read.rounds([j]), [
          BigInt(row.closesAt),
          BigInt(row.btcAnchorE8),
          BigInt(row.ethAnchorE8),
          BigInt(row.proof[0].priceE8),
          BigInt(row.proof[1].priceE8),
          BigInt(row.resultYesMask),
          2n,
        ])
        assert(await read.claimed([j]))
        for (let k = 0n; k < 10n; k++)
          assert.deepEqual(await read.position([report.operator, j, k]), [0n, 0n])
      }
    }
  }
  assert.equal(denied, 6)
  assert.equal(report.receipts.length, 21)
  assert.equal(nonces.get(owner.address), 15)
  assert.equal(nonces.get(agent.address), 6)
  assert.equal(new Set(report.receipts.map((tx) => tx.hash)).size, 21)
  assert(report.rounds.every((r) => r.openedAt && r.settledAt && r.claimedAt))
  assert.throws(() => nextCall(report))
  assert.equal(report.status, 'running') // This is not a public acceptance result.
  t.diagnostic(
    'Local integration gas: ' + report.receipts.reduce((total, r) => total + BigInt(r.gasUsed), 0n),
  )
})
