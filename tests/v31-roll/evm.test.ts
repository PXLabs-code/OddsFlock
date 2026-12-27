import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  encodeDeployData,
  formatUnits,
  getAddress,
  keccak256,
  parseEventLogs,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import { oracleAbi } from '../../src/v3/contract'
import { publicV3 } from '../../src/v3/config'
import { sourceUrls, type Observation } from '../../src/v3/oracle'
import { signObservation } from '../../src/v3/oracle-sign'
import { factoryAbi } from '../../src/v31/contracts'
import { type Pin } from '../../src/v31/series/pins'
import { oracleBytecode } from '../../scripts/v3-bytecode'
import { createBatchData, deployFactoryData } from '../../scripts/v31-contracts/deploy'
import { firstHourly, firstMidnight, launchPlan, toPin } from '../../scripts/v31-launch/plan'
import { Journal } from '../../scripts/v31-keeper/journal'
import { Control } from '../../scripts/v31-keeper/control'
import { unix, type Target } from '../../scripts/v31-keeper/policy'
import { maintain } from '../../scripts/v31-keeper/run'
import { oracleClose } from '../v3-oracle-fixture'
import { serve } from '../v3-harness/service'
import { spawnChain } from '../v3-harness/anvil'
import { isolated, plans, publication, type Certificate } from '../../scripts/v31-roll/plan'
import { execute, inspect } from '../../scripts/v31-roll/run'
import { fromKeeper } from '../../scripts/v31-roll/anchor'
import { verifyCertificate } from '../../scripts/v31-roll/verify'
import { certificateFile, extend, load } from '../../scripts/v31-roll/files'

// Offline-only measurements at simulated clock boundaries. Replay archived
// price triplets with new local timestamps; no public attestation is produced.
function replay(data: Observation[]): typeof fetch {
  return async (url) => {
    for (const o of data) {
      const { asset, closesAt: t, pricesE8 } = o
      const urls = sourceUrls(asset, t)
      const wide = urls[0]
        .replace('start=' + t, 'start=' + (t - 60))
        .replace('end=' + (t + 60), 'end=' + (t + 120))
      const i = wide === url ? 0 : urls.indexOf(String(url))
      if (i < 0) continue
      const p = formatUnits(BigInt(pricesE8[i]), 8)
      return Response.json(
        [
          [[t, Number(p), Number(p), Number(p), Number(p), 1]],
          {
            data: {
              pair: asset + '/USD',
              ohlc: [{ timestamp: String(t), low: p, high: p, open: p, close: p }],
            },
          },
          {
            code: 0,
            method: 'public/get-candlestick',
            result: {
              instrument_name: asset + '_USD',
              interval: '1m',
              data: [{ t: t * 1000, l: p, h: p, o: p, c: p }],
            },
          },
        ][i],
      )
    }
    throw Error('Unknown offline fixture URL')
  }
}

test('local V3.1 factory: real launch, independent keeper reports, four automatic rolls in one session and public proof replay', async (t) => {
  const chain = await spawnChain(firstHourly - 3600)
  t.after(() => chain.stop())
  const { client } = chain
  const original = globalThis.fetch
  let loseRollResponse = false,
    writesAfterFirstRound = 0
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(new URL(url instanceof Request ? url.url : String(url)).hostname, '127.0.0.1')
    const response = await original(url, options)
    if (String(options?.body ?? '').includes('eth_sendRawTransaction')) {
      writesAfterFirstRound++
      if (loseRollResponse) {
        loseRollResponse = false
        await response.text()
        throw Error('Loopback acknowledgement lost')
      }
    }
    return response
  })
  const publisher = privateKeyToAccount(generatePrivateKey())
  const reporter = generatePrivateKey()
  const signer = privateKeyToAccount(reporter).address
  await chain.fund(publisher.address)
  async function publish(data: Hex, to?: Address) {
    const nonce = await client.getTransactionCount({ address: publisher.address })
    const raw = await publisher.signTransaction({
      type: 'eip1559',
      chainId: 31337,
      nonce,
      to,
      data,
      value: 0n,
      gas: 15_000_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1n,
    })
    const hash = await client.sendRawTransaction({ serializedTransaction: raw })
    const receipt = await client.waitForTransactionReceipt({
      hash,
      timeout: 6500,
      checkReplacement: false,
    })
    assert.equal(receipt.status, 'success')
    return { receipt, nonce }
  }
  const deployed = await publish(
    encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] }),
  )
  const oracle = getAddress(deployed.receipt.contractAddress!)
  const creation = await publish(deployFactoryData(oracle, publisher.address))
  const factory = getAddress(creation.receipt.contractAddress!)
  const published: Pin[] = []
  const origins: Record<string, string> = {}
  const sources: Target[] = []
  const prices: Observation[] = []
  const signatures = new Map<string, Hex>()
  for (const close of [firstHourly + 9 * 3600, firstMidnight])
    for (const asset of ['BTC', 'ETH']) {
      const o = {
        ...oracleClose.find((p) => p.asset === asset)!,
        closesAt: close,
        observedAt: close + 60,
      }
      prices.push(o)
      signatures.set(
        asset + '@' + close,
        await signObservation({ chainId: 31337, oracle, signer }, o, reporter),
      )
    }
  for (const [i, plan] of launchPlan(publication.anchors).entries()) {
    const data = createBatchData(plan.period, plan.rows)
    const { receipt: r, nonce } = await publish(data, factory)
    const [event] = parseEventLogs({
      abi: factoryAbi,
      eventName: 'BatchCreated',
      logs: r.logs,
      strict: true,
    })
    const address = getAddress(event.args.markets)
    const pin = toPin(factory, i + 1, plan, address, {
      kind: plan.slug,
      hash: r.transactionHash,
      from: publisher.address,
      to: factory,
      created: null,
      block: String(r.blockNumber),
      blockHash: r.blockHash,
      nonce,
      gasUsed: String(r.gasUsed),
      gasPrice: String(r.effectiveGasPrice),
      inputHash: keccak256(data),
      time: Number((await client.getBlock()).timestamp),
    })
    published.push(pin)
    if (pin.slug.endsWith('-a')) continue
    const net = {
      ...publicV3,
      chainId: 31337 as const,
      oracle,
      signer,
      rpc: chain.rpc,
      address,
      block: r.blockNumber,
    }
    const api = await serve(net, async (id) => {
      const value = pin.catalogue[id - 1]
      return signatures.get(value.asset + '@' + value.closesAt) ?? '0x'
    })
    t.after(() => api.stop())
    origins[pin.slug] = api.origin
    sources.push({
      slug: pin.slug,
      net,
      origin: api.origin,
      ids: pin.period === 3600 ? [21, 22, 23, 24, 25] : [1, 2],
    })
  }
  const tmp = mkdtempSync(join(tmpdir(), 'px-roll-'))
  // Keep the simulated clock moving so finite retry limits remain effective.
  const now = Date.now.bind(Date)
  const offset = (firstMidnight + 700) * 1000 - now()
  t.mock.method(Date, 'now', () => now() + offset)
  const db = new Journal(join(tmp, 'settle'))
  const roll = new Journal(join(tmp, 'next'))
  t.after(() => {
    db.close()
    roll.close()
    rmSync(tmp, { force: true, recursive: true })
  })
  const logs: string[] = []
  const control = (db: Journal) =>
    new Control(db, unix() + 240, new AbortController().signal, (type, data) => {
      logs.push(JSON.stringify({ type, ...data }))
    })
  const ctl = control(roll)
  const settle = async (hourly: boolean) =>
    maintain(
      {
        targets: sources.filter((s) => s.slug.endsWith('-b') === hourly),
        allowVoid: false,
        once: true,
        reconcile: false,
        ephemeral: false,
      },
      control(db),
      {
        localFund: chain.fund,
        candles: replay(prices),
        afterSend: async () => {
          await client.mine({ blocks: 2 })
        },
      },
    )
  let submissions = 0,
    funding = 0
  const ctx = isolated({
    chainId: 31337,
    rpc: chain.rpc,
    oracle,
    factory,
    publisher: publisher.address,
    signer,
    published,
    origins,
    fund: async (address) => {
      funding++
      await chain.fund(address)
    },
    mine: async () => {
      submissions++
      await client.mine({ blocks: 2 })
      if (submissions === 2) {
        await chain.advance(firstMidnight + 660)
        await settle(false)
      }
    },
  })
  await inspect(ctx, ['hourly', 'weekly'], ctl.emit)
  const tooEarly = execute(ctx, ['hourly'], db.dir, ctl)
  await assert.rejects(tooEarly, /TOO_EARLY/)
  assert.equal(funding, 0)
  await chain.advance(firstHourly + 9 * 3600 + 660)
  await assert.rejects(execute(ctx, ['hourly'], db.dir, ctl), /MISSING_RECEIPTS/)
  assert.equal(funding, 0)
  await settle(true)
  const hourly = plans(ctx, 'hourly')[0]
  const key = 'BTC@' + hourly.priorClose
  const archived = signatures.get(key)!
  signatures.delete(key)
  await assert.rejects(fromKeeper(ctx, hourly, db.dir), /ARCHIVE_UNAVAILABLE/)
  await assert.rejects(execute(ctx, ['hourly'], db.dir, ctl), /ARCHIVE_UNAVAILABLE/)
  assert.equal(funding, 0)
  signatures.set(key, archived)
  const ethKey = 'ETH@' + hourly.priorClose
  const ethArchived = signatures.get(ethKey)!
  signatures.delete(ethKey)
  await assert.rejects(execute(ctx, ['hourly'], db.dir, ctl), /ARCHIVE_UNAVAILABLE/)
  assert.equal(funding, 0)
  signatures.set(ethKey, ethArchived)
  writesAfterFirstRound = 0
  loseRollResponse = true
  const certificates = await execute(ctx, ['hourly', 'weekly'], db.dir, ctl)
  assert.equal(funding, 1)
  assert.equal(submissions, 4)
  assert.equal(certificates.length, 2)
  assert.equal(new Set(certificates.flatMap((c) => c.records.map((r) => r.receipt.from))).size, 1)
  assert.deepEqual(
    certificates.flatMap((c) => c.records.map((r) => r.receipt.nonce)),
    [0, 1, 2, 3],
  )
  let next = published
  for (const cert of certificates) {
    const artifact = load<Certificate>(certificateFile(roll.dir, cert.round))
    assert.deepEqual(artifact, cert)
    const result = await verifyCertificate(ctx, artifact)
    assert.deepEqual(result, cert)
    for (const row of cert.records) {
      assert.equal(row.pin.catalogue.length, 5)
      assert.equal(row.pin.automatic, true)
      assert.equal(row.pin.catalogue[2].targetE8, row.source.observation.priceE8)
      assert.equal(
        row.pin.catalogue[0].closesAt,
        cert.round === 'hourly' ? firstHourly + 10 * 3600 : firstMidnight + 604800,
      )
      if (cert.round === 'weekly') assert(row.daily && row.daily.proofHash === row.source.proofHash)
    }
    const pins = cert.records.map((r) => r.pin)
    next = extend(next, pins)
    assert.deepEqual(extend(next, pins), next)
    assert.throws(() => extend(next, [{ ...pins[0], slug: 'duplicate' }]), /PIN_CONFLICT/)
  }
  assert.equal(next.length, 10)
  const corrupt = structuredClone(certificates[0])
  corrupt.records[0].pin.catalogue[1].targetE8 = '100'
  await assert.rejects(verifyCertificate(ctx, corrupt))
  const wrongSource = structuredClone(certificates[1])
  wrongSource.records[0].daily!.transaction = wrongSource.records[0].source.transaction
  await assert.rejects(verifyCertificate(ctx, wrongSource))
  const wrongOrder = structuredClone(certificates[0])
  wrongOrder.records.reverse()
  await assert.rejects(verifyCertificate(ctx, wrongOrder))
  signatures.clear()
  await execute(ctx, ['hourly', 'weekly'], db.dir, ctl, false, true)
  await execute(ctx, ['hourly', 'weekly'], db.dir, ctl)
  assert.equal(funding, 1)
  assert.equal(submissions, 4)
  assert.equal(logs.filter((s) => s.includes('roll_reserved')).length, 4)
  assert.equal(logs.filter((s) => s.includes('BROADCAST_UNCERTAIN')).length, 1)
  assert.equal(writesAfterFirstRound, 8) // four new batches, four later daily/weekly settlements
  assert(!/privateKey|serializedTransaction/.test(logs.join('\n')))
  t.diagnostic(
    'Loopback roll gas ' +
      certificates.flatMap((c) => c.records.map((r) => r.receipt.gasUsed)).join(', '),
  )
})
