import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatUnits } from 'viem'
import { startFixture } from '../v3-harness/fixture'
import { closesAt } from '../v3-harness/ledger'
import { oracleClose } from '../v3-oracle-fixture'
import { sourceUrls } from '../../src/v3/oracle'
import { Journal, review } from '../../scripts/v31-keeper/journal'
import { verifyReport, writeReports } from '../../scripts/v31-keeper/report'
import { maintain, readOnly } from '../../scripts/v31-keeper/run'
import { Control } from '../../scripts/v31-keeper/control'
import { createAccount } from '../../scripts/v31-keeper/account'
import {
  executeJob,
  inspectJob,
  inventory,
  reconcile,
  type LocalChain,
} from '../../scripts/v31-keeper/engine'
import { unix, type Target } from '../../scripts/v31-keeper/policy'

function replayClock(t: TestContext) {
  const now = Date.now.bind(Date)
  const offset = (closesAt + 700) * 1000 - now()
  t.mock.method(Date, 'now', () => now() + offset)
}

function candles(onCall: () => void, revised = false): typeof fetch {
  return async (url) => {
    onCall()
    for (const { asset, pricesE8 } of oracleClose) {
      const urls = sourceUrls(asset, closesAt)
      const wider = urls[0]
        .replace('start=' + closesAt, 'start=' + (closesAt - 60))
        .replace('end=' + (closesAt + 60), 'end=' + (closesAt + 120))
      const i = url === wider ? 0 : urls.indexOf(String(url))
      if (i < 0) continue
      const price = formatUnits(BigInt(pricesE8[i]) + (revised && i === 0 ? 1000000n : 0n), 8)
      return Response.json(
        [
          [[closesAt, ...Array(4).fill(Number(price)), 1]],
          {
            data: {
              pair: asset + '/USD',
              ohlc: [{ timestamp: String(closesAt), low: price, high: price, open: price, close: price }],
            },
          },
          {
            code: 0,
            method: 'public/get-candlestick',
            result: {
              instrument_name: asset + '_USD',
              interval: '1m',
              data: [{ t: closesAt * 1000, l: price, h: price, o: price, c: price }],
            },
          },
        ][i],
      )
    }
    throw Error('No requests outside the archived local fixture')
  }
}

test('loopback 31337: delayed lock, revised candles blocked, uncertain send reconciled, shared locks and conditional void', async (t) => {
  const fixture = await startFixture()
  replayClock(t)
  t.after(() => fixture.stop())
  const { client, network: net, origin } = fixture
  const target: Target = { slug: 'local', net, origin, ids: Array.from({ length: 11 }, (_, i) => i + 1) }
  const job = (id: number) => ({ target, id })
  const advance = async (time: number) => {
    await client.removeBlockTimestampInterval()
    await client.setNextBlockTimestamp({ timestamp: BigInt(time) })
    await client.mine({ blocks: 1 })
    await client.setBlockTimestampInterval({ interval: 1 })
  }
  const dir = mkdtempSync(join(tmpdir(), 'keeper-'))
  let db = new Journal(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const events: string[] = []
  const control = () =>
    new Control(db, unix() + 120, new AbortController().signal, (event, info) =>
      events.push(JSON.stringify({ event, ...info })),
    )
  let ctl = control()
  const signer = () => createAccount([target], true, ctl, { localFund: fixture.fund })
  let account = signer()
  let calls = 0,
    sends = 0
  const local: LocalChain = {
    candles: candles(() => calls++),
    afterSend: async () => {
      sends++
      await client.mine({ blocks: 1 })
    },
  }
  assert.equal((await inventory(target)).counts.open, 11)
  await fixture.closeTrading()
  assert.equal(await executeJob(job(1), account, false, ctl, local), false)
  assert.equal(calls, 0)
  await advance(closesAt + 660)
  await assert.rejects(
    inspectJob(job(1), false, { ...local, candles: candles(() => {}, true) }, ctl),
    /VENUE_REVISED/,
  )
  assert.equal(db.pending(), undefined)
  assert.equal(review(dir, [target])[0].revisions.length, 1)
  const originalFetch = globalThis.fetch
  let rawCalls = 0
  const mock = t.mock.method(
    globalThis,
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      assert.equal(new URL(url).hostname, '127.0.0.1')
      const body = String(init?.body ?? '')
      const response = await originalFetch(input, init)
      if (body.includes('eth_sendRawTransaction')) {
        rawCalls++
        await response.text()
        throw Error('discarded loopback response')
      }
      return response
    },
  )
  await assert.rejects(
    executeJob(job(1), account, false, ctl, {
      ...local,
      afterSend: async (hash) => {
        await local.afterSend(hash)
        throw Error('interrupted before receipt')
      },
    }),
    /interrupted before receipt/,
  )
  mock.mock.restore()
  assert.equal(rawCalls, 1)
  assert(events.some((s) => s.includes('BROADCAST_UNCERTAIN')))
  assert.equal(calls, 4)
  const original = db.pending()
  assert(original)
  db.close()
  db = new Journal(dir)
  ctl = control()
  assert.deepEqual(db.pending(), original)
  await reconcile([target], ctl)
  assert.equal(db.pending(), undefined)
  assert.equal(db.find(job(1))?.receipt?.status, 'confirmed')
  account = signer()
  await assert.rejects(executeJob(job(1), account, false, ctl, local), /DUPLICATE_ATTEMPT/)
  for (let i = 2; i <= 9; i++) assert(await executeJob(job(i), account, false, ctl, local))
  assert.equal(calls, 8)
  assert.equal(db.find(job(5))?.tx.sourceMarketId, 1)
  assert.equal(db.find(job(9))?.tx.sourceMarketId, 6)
  await advance(closesAt + 86400)
  await assert.rejects(executeJob(job(11), account, false, ctl, local), /VOID_DISABLED/)
  assert(await executeJob(job(10), account, false, ctl, local))
  assert(await executeJob(job(11), account, true, ctl, local))
  assert.equal(calls, 8)
  assert.equal(sends, 11)
  const summary = await inventory(target)
  assert.equal(summary.counts.resolved, 10)
  assert.equal(summary.counts.void, 1)
  assert.equal(summary.estimate.gas, '0')
  assert(db.spent(account.address) > 0n)
  assert.equal(db.find(job(11))?.tx.result, 'VOID')
  assert.equal(events.filter((s) => s.includes('"event":"receipt"')).length, 11)
  const reports = writeReports(target, summary, ctl)
  assert.equal(reports.length, 3)
  assert.deepEqual(writeReports(target, summary, ctl), reports)
  assert.equal(events.filter((s) => s.includes('group_complete')).length, 3)
  const audit = review(dir, [target])
  assert.deepEqual(
    audit[0].changes.map((m) => m.after.state),
    ['waiting', 'eligible', 'resolved'],
  )
  assert.deepEqual(
    audit[1].changes.map((m) => m.after.state),
    ['shared', 'resolved'],
  )
  assert.deepEqual(
    audit[10].changes.map((m) => m.after.state),
    ['voidable', 'void'],
  )
  for (const file of reports) {
    const path = join(dir, 'reports', file)
    const raw = readFileSync(path, 'utf8')
    assert(!/privateKey|rpc|127\.0\.0\.1|signedTransaction|sender/.test(raw))
    const verified = await verifyReport(path, target)
    assert.equal(verified.observedOnly, 0)
    assert.equal(verified.verifiedReceipts, verified.markets.length)
    if (verified.asset === 'SOL') {
      const corrupt = join(dir, 'changed.json')
      verified.markets[0].priceE8 = '11'
      writeFileSync(corrupt, JSON.stringify(verified))
      await assert.rejects(verifyReport(corrupt, target), /REPORT_MISMATCH/)
      await assert.rejects(verifyReport(corrupt), /UNSUPPORTED_DEPLOYMENT/)
    }
  }
})

test('foreground and once modes only process selected markets, survive a failed pass and restart without new funding', async (t) => {
  const fixture = await startFixture()
  replayClock(t)
  t.after(() => fixture.stop())
  const { client, network: net, origin } = fixture
  const target: Target = { slug: 'local', net, origin, ids: [1, 2, 3, 4, 5] }
  const dir = mkdtempSync(join(tmpdir(), 'keeper-'))
  const db = new Journal(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const events: string[] = []
  const ctl = new Control(db, unix() + 120, new AbortController().signal, (name, fields) =>
    events.push(JSON.stringify({ name, ...fields })),
  )
  const options = { targets: [target], allowVoid: false, ephemeral: false, once: true, reconcile: false }
  let calls = 0,
    funded = 0,
    sends = 0
  const local = {
    candles: candles(() => calls++),
    localFund: async (addr: Parameters<typeof fixture.fund>[0]) => {
      funded++
      await fixture.fund(addr)
    },
    afterSend: async () => {
      sends++
      await client.mine({ blocks: 1 })
    },
  }
  await readOnly([target], ctl.emit)
  assert.equal(fixture.requests['/api/v3/oracle/'], undefined)
  await maintain(options, ctl, local)
  assert.equal(funded, 0)
  await client.removeBlockTimestampInterval()
  await client.setNextBlockTimestamp({ timestamp: BigInt(closesAt + 660) })
  await client.mine({ blocks: 1 })
  await client.setBlockTimestampInterval({ interval: 1 })
  await assert.rejects(
    maintain(options, ctl, { ...local, candles: async () => new Response('', { status: 503 }) }),
    /INCOMPLETE_SWEEP/,
  )
  assert.equal(funded, 0)
  assert.equal(fixture.requests['/api/v3/oracle/'], 1)
  await maintain({ ...options, once: false }, ctl, local)
  await maintain(options, ctl, local)
  await maintain({ ...options, reconcile: true }, ctl, local)
  assert.equal(funded, 1)
  assert.equal(sends, 5)
  assert.equal(calls, 4)
  assert.equal(fixture.requests['/api/v3/oracle/'], 2)
  assert.equal(readdirSync(join(dir, 'reports')).length, 1)
  assert.equal((await inventory({ ...target, ids: [6] })).counts.eligible, 1)
  assert(events.some((s) => s.includes('SOURCE_UNAVAILABLE')))
  assert(events.some((s) => s.includes('retry_later')))
})
