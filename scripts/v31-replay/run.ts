import { spawnChain } from './anvil'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  decodeFunctionData,
  getAddress,
  keccak256,
  type Address,
  type LocalAccount,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { curveQuote } from '../../src/eth/pricing'
import { abi } from '../../src/v3/contract'
import { verifyV3Intent } from '../../src/v3/intent'
import { V3Reader } from '../../src/v3/reader'
import { signObservation } from '../../src/v3/oracle-sign'
import { parseObservation, reporterDelay } from '../../src/v3/oracle'
import type { V3Intent } from '../../src/v3/types'
import { localChainId, gasCredit } from '../../tests/v3-harness/anvil'
import { callGas, maxGasPrice } from '../../tests/v3-harness/envelope'
import { assertDeployment } from '../../tests/v3-harness/ledger'
import { commitment, maxShares, perPoolBudget, predict, queue, trim, type Pick } from './policy'
import { deployment, plan, genesis, settleTime, closesAt, unit, deploymentGas, seed } from './plan'
import {
  archiveName,
  compress,
  scheme,
  send,
  signedInput,
  stamp,
  type Header,
  type Entry,
  fail,
} from './archive'

async function run() {
  const flags = process.argv.slice(2)
  assert(
    flags.length === 0 || (flags.length === 1 && flags[0] === '--smoke'),
    'Expected no args or --smoke',
  )
  const mode = flags.length ? 'smoke' : 'full'
  const p = plan(mode)
  const start = performance.now()
  const createdAt = new Date().toISOString()
  const chain = await spawnChain(genesis)
  const { client } = chain
  try {
    const deployer = privateKeyToAccount(generatePrivateKey())
    const reporter = generatePrivateKey()
    const signer = privateKeyToAccount(reporter).address
    const wallets = Array.from({ length: p.size }, () => privateKeyToAccount(generatePrivateKey()))
    const owners = [deployer, ...wallets]
    assert.equal(new Set([signer, ...owners.map((a) => a.address)]).size, p.size + 2)
    const { networks, creation } = deployment(p, deployer.address, signer, chain.rpc)
    const rows: Entry[] = []
    const nonces = new Map<Address, number>()
    const gas = new Map<Address, bigint>()
    async function submit(owner: LocalAccount, data: Hex, to?: Address) {
      const from = owner.address
      const nonce = nonces.get(from) ?? 0
      const gasLimit = to ? callGas : deploymentGas
      const used = gas.get(from) ?? 0n
      assert(used + gasLimit * maxGasPrice <= gasCredit)
      const raw = await owner.signTransaction({
        type: 'eip1559',
        chainId: localChainId,
        nonce,
        to,
        data,
        value: 0n,
        gas: gasLimit,
        maxFeePerGas: maxGasPrice,
        maxPriorityFeePerGas: 1n,
      })
      assert.equal(signedInput(raw, to, nonce), data)
      const receipt = await send(client, raw, from, to)
      nonces.set(from, nonce + 1)
      gas.set(from, used + receipt.gasUsed * receipt.effectiveGasPrice)
      return { entry: stamp(receipt, raw), receipt }
    }
    await chain.fund(deployer.address)
    for (const [i, data] of creation.entries()) {
      const { entry, receipt } = await submit(deployer, data)
      assert(receipt.contractAddress)
      assert.equal(
        getAddress(receipt.contractAddress),
        i === 0 ? networks[0].oracle : networks[i - 1].address,
      )
      rows.push({ ...entry, action: 'deploy' })
    }
    for (const net of networks) await assertDeployment(client, net)
    for (const w of wallets) await chain.fund(w.address)
    const gross = networks.map(() => wallets.map(() => 0n))
    const tradeNonce = networks.map(() => wallets.map(() => 0))
    async function approve(
      reader: V3Reader,
      owner: LocalAccount,
      order: V3Intent,
      index?: number,
      pick?: Pick,
    ) {
      const intent = Object.freeze(order)
      assert(intent.action !== 'voidMarket')
      const { net } = reader
      assert.equal(net.chainId, localChainId)
      assert.equal(intent.from, owner.address)
      const prepared = await reader.prepare(intent)
      const tx = verifyV3Intent(intent, prepared, net)
      assert(
        tx.from === owner.address &&
          tx.to === net.address &&
          tx.chainId === localChainId &&
          tx.value === '0x0',
      )
      assert(BigInt(prepared.gasUnits) <= callGas)
      const decoded = decodeFunctionData({ abi, data: tx.data })
      assert.equal(decoded.functionName, intent.action)
      if ('side' in intent) {
        assert(pick && prepared.quote && prepared.quote.beforeYesBps === pick.poolBps)
        assert.equal(prepared.simulationResult, intent.expectedMicro)
        assert.deepEqual(decoded.args, [
          BigInt(intent.marketId),
          intent.side === 'YES',
          BigInt(intent.shares),
          BigInt(intent.limitMicro),
          BigInt(prepared.deadline),
          BigInt(intent.expectedNonce),
        ])
      } else if (intent.action === 'faucet') {
        assert.equal(decoded.args, undefined)
      } else if (intent.action === 'settle') {
        assert.deepEqual(decoded.args, [BigInt(intent.marketId), intent.proof])
      } else {
        assert.equal(intent.action, 'claim')
        assert.deepEqual(decoded.args, [BigInt(intent.marketId)])
      }
      await reader.confirm()
      const forecastSig =
        pick && intent.action === 'buy'
          ? await owner.signTypedData(
              commitment(net.address, intent.marketId, pick, prepared.block.hash, keccak256(tx.data)),
            )
          : undefined
      const { entry } = await submit(owner, tx.data, net.address)
      assert.equal(entry.block, Number(reader.head.number) + 1)
      rows.push({
        ...entry,
        action: intent.action,
        index,
        amount: prepared.simulationResult,
        poolBps: pick?.poolBps,
        yesBps: pick?.yesBps,
        forecastSig,
      })
      if (rows.length % 1000 === 0)
        console.log(
          rows.length +
            '/' +
            p.total +
            ' signed, ' +
            Math.round((performance.now() - start) / 1000) +
            ' s',
        )
    }
    for (const net of networks)
      for (const w of wallets) {
        await approve(await V3Reader.open(net), w, { from: w.address, action: 'faucet' })
      }
    for (const m of p.markets) {
      const net = networks[m.group]
      const book = new Map<number, Pick>()
      for (const action of ['buy', 'sell'] as const)
        for (const i of queue(p.size, m.index, action === 'sell')) {
          const reader = await V3Reader.open(net)
          const live = await reader.market(m.marketId)
          assert(
            live.status === 'open' &&
              live.asset === m.open.asset &&
              BigInt(live.targetE8) === m.definition.target,
          )
          const buy = action === 'buy'
          const pick = buy ? predict(i, m.open, m.definition.target, live.yesBps) : book.get(i)!
          const shares = buy ? pick.shares : trim(i, pick, live.yesBps)
          const { side } = pick
          assert(Number.isSafeInteger(shares) && shares >= 1 && shares <= maxShares)
          const pool = {
            yesReserve: BigInt(live.yesReserveMicro),
            noReserve: BigInt(live.noReserveMicro),
          }
          const expected = curveQuote(pool, side === 'YES', buy, BigInt(shares), unit)
          assert(expected && expected > 0n && expected <= BigInt(shares) * unit)
          if (buy) {
            book.set(i, pick)
            gross[m.group][i] += expected
            assert(gross[m.group][i] <= perPoolBudget)
          }
          const owner = wallets[i]
          const intent = {
            action,
            from: owner.address,
            marketId: m.marketId,
            side,
            shares,
            expectedMicro: String(expected),
            limitMicro: String(expected),
            expectedNonce: String(tradeNonce[m.group][i]++),
          }
          await approve(reader, owner, intent, m.index, { ...pick, poolBps: live.yesBps })
        }
    }
    assert.equal(rows.length, p.beforeClose)
    assert(Number((await client.getBlock()).timestamp) < closesAt)
    await chain.advance(settleTime)
    // The reporter obtains closing samples only after the last trading block.
    const { oracleClose } = await import('../../tests/v3-oracle-fixture')
    for (const m of p.markets) {
      const reader = await V3Reader.open(networks[m.group])
      const historical = parseObservation(
        oracleClose.find((o) => o.asset === m.open.asset && o.closesAt === closesAt),
      )
      assert(reader.header.block.time >= historical.observedAt + reporterDelay)
      const proof =
        m.sourceMarketId === m.marketId ? await signObservation(reader.net, historical, reporter) : '0x'
      await approve(
        reader,
        deployer,
        { from: deployer.address, action: 'settle', marketId: m.marketId, proof },
        m.index,
      )
    }
    for (const m of p.markets)
      for (const owner of wallets) {
        await approve(
          await V3Reader.open(networks[m.group]),
          owner,
          { from: owner.address, action: 'claim', marketId: m.marketId },
          m.index,
        )
      }
    assert.equal(rows.length, p.total)
    for (const net of networks) {
      const at = { address: net.address, abi }
      assert.equal(await client.readContract({ ...at, functionName: 'totalCollateral' }), 0n)
      assert.equal(
        await client.readContract({ ...at, functionName: 'balanceOf', args: [net.address] }),
        0n,
      )
    }
    assert(2n * seed > 2n * perPoolBudget)
    const header: Header = {
      scheme,
      chainId: localChainId,
      mode,
      genesis,
      settleTime,
      createdAt,
      elapsedMs: Math.ceil(performance.now() - start),
      deployer: deployer.address,
      signer,
      wallets: wallets.map((w) => w.address),
    }
    const bytes = compress({ header, rows })
    const path = join(mkdtempSync(join(tmpdir(), 'oddsflock-v31-')), archiveName)
    writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' })
    console.log({
      status: 'captured, replay required',
      mode,
      signed: rows.length,
      elapsedMs: header.elapsedMs,
      bytes: bytes.length,
      path,
    })
  } finally {
    await chain.stop()
  }
}
run().catch(fail)
