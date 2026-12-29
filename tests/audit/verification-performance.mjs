import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { browserLaunch } from '../browser-launch.mjs'
import { createApp, openStore } from '../../scripts/vps.mjs'
import { createHash } from 'node:crypto'
import { verify } from '../../src/features/reconciliation/verify.ts'
import { proof } from '../unit/reconciliation-fixture.ts'
import { account } from '../unit/reconciliation-fixture.ts'
import { buildOperations, validOperations } from '../../src/features/reconciliation/operations.ts'
import { periods, validRankings, buildRankings } from '../../src/features/reconciliation/ranking.ts'
import { publish } from '../../src/features/reconciliation/publications.ts'

const paired = process.argv[3] === '--paired'
assert.deepEqual(process.argv.slice(2), paired ? ['--isolated', '--paired'] : ['--isolated'])
const dir = mkdtempSync(join(tmpdir(), 'of-bench-')),
  filename = join(dir, 'isolated.sqlite')
const { origin } = JSON.parse(readFileSync('dist/release.json', 'utf8')),
  host = new URL(origin).host
const cutoff = Math.floor(Date.now() / 1000) - 60,
  local = '127.0.0.1'
// Synthetic deterministic stress cohort. Two disjoint top 100 lists mean
// each period must transport 200 distinct summaries and evidence digests.
// Timing excludes preparation, as on the read-only application path.
const digest = (label) =>
  createHash('sha256')
    .update('synthetic-performance/' + label)
    .digest('hex')
const db = openStore(filename)
for (const period of periods) {
  const start = period === 'all' ? 0 : cutoff - { day: 1, week: 7, month: 30 }[period] * 86400
  const roster = Array.from({ length: 1000 }, (_, i) => '0x' + digest('wallet/' + i).slice(0, 40))
  const candidates = []
  for (const [i, wallet] of roster.entries()) {
    const x = account(period === 'all' ? {} : { pUSD: 1000 }, {}, wallet)
    const { a } = x
    if (i < 200) {
      const amount = i < 100 ? 600 + i : 50
      const expected = i < 100 ? 200 - i : 100 - (i - 100) / 2
      x.entry('BUY', { pUSD: -amount, 1: 1000 })
      x.mark('1', ((expected + amount) / 1000).toFixed(6), cutoff)
      a.receipts[0].block.at = a.activity[0].at = cutoff - 200
    }
    a.period = period
    a.start = start
    a.end = cutoff
    a.opening.block.at = start
    a.opening.block.nextAt = start + 1
    if (period === 'all') {
      a.opening.block.number = 0
      a.opening.balances = []
      if (i < 200) {
        const deposit = x.entry('DEPOSIT', { pUSD: 1000 }, {}, 2)
        deposit.block.number = 1
        deposit.block.at = 1
      } else a.closing.balances = []
    }
    if (i < 200) {
      a.receipts[0].block.number = 400
    }
    a.closing.block.at = cutoff
    a.closing.block.nextAt = cutoff + 1
    const report = verify(a, cutoff + 5, i < 200 ? proof : undefined)
    const auditId = digest(period + '/' + wallet)
    if (i === 0 && period === 'month') {
      const operations = buildOperations(report, auditId, cutoff + 10)
      await publish(db, operations, validOperations, cutoff + 10)
    }
    candidates.push({
      wallet,
      auditId,
      name: i === 0 ? 'Fixture 1' : 'Fixture ' + digest(wallet).slice(0, 15),
      report,
    })
  }
  const f = buildRankings(period, start, cutoff, cutoff + 10, roster, candidates)
  assert.equal(f.body.results.length, 200)
  assert.equal(f.body.amount[0].wallet, roster[0])
  assert.equal(f.body.rate[0].wallet, roster[100])
  await publish(db, f, validRankings, cutoff + 10)
}
db.close()

function stats(a) {
  const values = [...a].sort((a, b) => a - b)
  const pct = (p) => Number(values[Math.ceil(p * a.length) - 1].toFixed(2))
  return { n: a.length, p50: pct(0.5), p95: pct(0.95), max: pct(1) }
}
const endpoint = '/api/v4/discover/?action=verification'
let bytes, gzBytes, brBytes, bodyDigest
async function get(port, start = performance.now(), coding) {
  const req = request({
    host: local,
    port,
    path: endpoint,
    headers: { host, 'X-OddsFlock': 'discover', 'Accept-Encoding': coding ?? 'gzip;q=0, br;q=0' },
    signal: AbortSignal.timeout(15000),
  })
  req.end()
  const [res] = await once(req, 'response')
  const pieces = []
  for await (const c of res) pieces.push(c)
  const received = performance.now()
  assert.equal(res.statusCode, 200)
  const buf = Buffer.concat(pieces)
  if (coding === 'gzip') gzBytes = buf.length
  else if (coding === 'br') brBytes = buf.length
  else bytes = buf.length
  assert.equal(res.headers['content-encoding'], coding)
  assert.match(res.headers.vary, /Accept-Encoding/)
  const plain = coding === 'br' ? brotliDecompressSync(buf) : coding === 'gzip' ? gunzipSync(buf) : buf
  const observed = createHash('sha256').update(plain).digest('hex')
  bodyDigest ??= observed
  assert.equal(observed, bodyDigest)
  const data = JSON.parse(plain)
  assert.equal(data.length, 4)
  assert.ok(
    data.every(
      (r, i) =>
        r.status === 'VERIFIED' &&
        r.frame.body.period === periods[i] &&
        r.frame.body.amount.length === 100,
    ),
  )
  return received - start
}
async function cold() {
  const start = performance.now()
  const child = fork(new URL('./performance-child.mjs', import.meta.url), [basename(dir)], {
    execArgv: [],
  })
  try {
    const [port] = await once(child, 'message', { signal: AbortSignal.timeout(15000) })
    const ready = performance.now()
    const requestMs = await get(port, ready)
    return { startup: ready - start, firstRequest: requestMs, total: ready - start + requestMs }
  } finally {
    if (child.connected) {
      child.disconnect()
      await once(child, 'exit')
    }
  }
}
const listen = async (server) => {
  server.listen(0, local)
  await once(server, 'listening')
  return server.address().port
}
const stop = async (server) => {
  if (!server?.listening) return
  const closed = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await closed
}
// No auth and no live public feeds. Forward the actual built static assets,
// score endpoint and operation index. Make all other APIs unavailable.
let app, browser
const proxies = []
const extras = new Map()
function gateway(port, coding) {
  return createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost'),
      action = u.searchParams.get('action')
    if (u.pathname.startsWith('/api/') && !['verification', 'operations'].includes(action)) {
      extras.set(action ?? u.pathname, (extras.get(action ?? u.pathname) ?? 0) + 1)
      res.writeHead(404).end()
      return
    }
    const headers = { ...req.headers, host }
    if (coding !== 'auto') {
      // Limit the upstream offer to one encoding already advertised by the browser.
      const offered = (headers['accept-encoding'] ?? '').toLowerCase().split(/,\s*/)
      if (!offered.includes(coding)) return res.writeHead(406).end()
      headers['accept-encoding'] = coding
    }
    const forward = request({ hostname: local, port, path: req.url, headers }, (reply) => {
      res.writeHead(reply.statusCode, reply.headers)
      reply.pipe(res)
    })
    forward.on('error', () => res.writeHead(503).end())
    req.pipe(forward)
  })
}

async function client(port, condition, requested) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'UTC',
    serviceWorkers: 'block',
  })
  try {
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    let reads = 0,
      encoding
    // Check what the browser received after gateway and VPS negotiation.
    page.on('response', (r) => {
      if (r.url().endsWith(endpoint)) encoding = r.headers()['content-encoding'] ?? 'identity'
    })
    page.on('request', (r) => {
      if (r.url().endsWith(endpoint)) reads++
    })
    if (condition !== 'loopback') {
      const weak = condition === 'weak'
      const channel = await context.newCDPSession(page)
      await channel.send('Network.enable')
      await channel.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: weak ? 150 : 30,
        downloadThroughput: weak ? 187500 : 3750000,
        uploadThroughput: weak ? 93750 : 1250000,
      })
    }
    page.setDefaultTimeout(30000)
    await page.goto('http://' + local + ':' + port + '/', { waitUntil: 'commit' })
    // Use the second animation frame after the target row enters the DOM.
    // This includes JavaScript download, hydration, decoding and rendering.
    const time = await page.evaluate(async () => {
      const paint = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      const until = async (condition) => {
        const deadline = performance.now() + 25000
        while (!condition()) {
          if (performance.now() > deadline) throw Error('benchmark view did not render')
          await new Promise((done) => requestAnimationFrame(done))
        }
      }
      const row = () => document.querySelector('[data-testid="rank-row"]')
      await until(
        () =>
          row()?.innerText.includes('Fixture 1') &&
          document.querySelector('.verification-strip')?.innerText.includes('已独立验证'),
      )
      await paint()
      const first = performance.now(),
        switches = []
      for (const label of ['24小时', '7天', '全部', '30天']) {
        const el = [...document.querySelectorAll('.periods button')].find((b) => b.innerText === label)
        const start = performance.now()
        el.click()
        await until(
          () => el.getAttribute('aria-pressed') === 'true' && row()?.innerText.includes('Fixture 1'),
        )
        await paint()
        switches.push(performance.now() - start)
      }
      const start = performance.now()
      row().querySelector('.person button').click()
      await until(
        () =>
          document.querySelector('.profile summary') && document.querySelector('.verified-operations li'),
      )
      await paint()
      const entry = performance
        .getEntriesByType('resource')
        .find((r) => r.name.endsWith('?action=verification'))
      return {
        first,
        switches,
        detail: performance.now() - start,
        apiStart: entry.startTime,
        apiDuration: entry.duration,
        apiBytes: entry.encodedBodySize,
        afterResponse: first - entry.responseEnd,
      }
    })
    assert(['identity', 'gzip', 'br'].includes(encoding))
    if (requested) assert.equal(encoding, requested)
    assert.deepEqual(errors, [])
    assert.equal(reads, 1)
    return { ...time, encoding }
  } finally {
    await context.close()
  }
}
try {
  const processCold = [],
    hot = [],
    parallel = [],
    gzip = [],
    br = []
  for (let i = 0; i < 25; i++) processCold.push(await cold())
  const { server } = await createApp({ origin, filename })
  app = server
  const port = await listen(app)
  await get(port)
  for (let i = 0; i < 80; i++) hot.push(await get(port))
  for (let i = 0; i < 40; i++) {
    gzip.push(await get(port, performance.now(), 'gzip'))
    br.push(await get(port, performance.now(), 'br'))
  }
  for (let i = 0; i < 8; i++)
    parallel.push(...(await Promise.all(Array.from({ length: 12 }, () => get(port)))))
  const api = {
    processCold: stats(processCold.map((t) => t.total)),
    startup: stats(processCold.map((t) => t.startup)),
    firstRequest: stats(processCold.map((t) => t.firstRequest)),
    hot: stats(hot),
    parallel12: stats(parallel),
    gzip: stats(gzip),
    br: stats(br),
    bytes,
    gzipBytes: gzBytes,
    brBytes,
  }
  console.log('API', JSON.stringify(api))
  const gateways = new Map()
  for (const coding of paired ? ['gzip', 'br'] : ['auto']) {
    const proxy = gateway(port, coding)
    proxies.push(proxy)
    gateways.set(coding, await listen(proxy))
  }
  browser = await chromium.launch(browserLaunch('chromium'))
  const views = []
  for (const condition of paired ? ['normal', 'weak'] : ['loopback', 'normal', 'weak']) {
    const groups = new Map([...gateways.keys()].map((name) => [name, []]))
    // Keep both arms on the same server, process and synthetic dataset.
    // Each run gets a new browser context. Alternate which encoding goes first.
    const count = !paired && condition === 'weak' ? 6 : 20
    for (let i = 0; i < count; i++) {
      const order = [...groups.keys()]
      if (i % 2) order.reverse()
      for (const name of order) {
        const t = await client(gateways.get(name), condition, paired ? name : undefined)
        assert.equal(t.apiBytes, { identity: bytes, gzip: gzBytes, br: brBytes }[t.encoding])
        groups.get(name).push(t)
      }
    }
    for (const [requested, timing] of groups) {
      const data = {
        requested,
        condition:
          condition === 'weak'
            ? '150ms 1.5Mbps CDP'
            : condition === 'normal'
              ? '30ms 30Mbps CDP'
              : 'loopback',
        observedApiEncoding: Object.fromEntries(
          ['identity', 'gzip', 'br'].map((c) => [c, timing.filter((t) => t.encoding === c).length]),
        ),
        apiStart: stats(timing.map((t) => t.apiStart)),
        apiDuration: stats(timing.map((t) => t.apiDuration)),
        afterResponse: stats(timing.map((t) => t.afterResponse)),
        first: stats(timing.map((t) => t.first)),
        switches: stats(timing.flatMap((t) => t.switches)),
        detailWithIndex: stats(timing.map((t) => t.detail)),
      }
      views.push(data)
      console.log('BROWSER', JSON.stringify(data))
    }
    if (paired) {
      const diffs = groups.get('gzip').map((t, i) => t.first - groups.get('br')[i].first)
      views.at(-1).firstGzipMinusBr = { ...stats(diffs), brFaster: diffs.filter((d) => d > 0).length }
    }
  }
  console.log(
    JSON.stringify({
      synthetic: true,
      paired,
      network: 'loopback HTTP',
      browser: browser.version(),
      units: 'ms',
      periods: 4,
      samplePerPeriod: 1000,
      eligiblePerPeriod: 200,
      api,
      views,
      otherApiRequests: Object.fromEntries(extras),
    }),
  )
} finally {
  await browser?.close()
  await Promise.all(proxies.map(stop))
  await stop(app)
  rmSync(dir, { recursive: true, force: true })
}
