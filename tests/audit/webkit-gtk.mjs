// Optional, unpatched Linux WebKitGTK smoke suite. Run only inside the
// isolated QA container after "npm run build". It uses the same test-only
// upstream as Playwright. It does not count as a real iOS or Safari check.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { cohort } from '../unit/reconciliation-boards.ts'
import {
  periods,
  shelfLife,
  streamFor,
  validRankings,
} from '../../src/features/reconciliation/ranking.ts'
import { periodStart } from '../../src/features/trading/period-activity.ts'
import { fingerprint } from '../../src/features/leaderboard/integrity.ts'

assert.deepEqual(process.argv.slice(2), ['--isolated'])
const host = '127.0.0.1',
  driver = 'http://127.0.0.1:9535'
const next = spawn(
  process.execPath,
  [
    '--import',
    './tests/e2e/e2e-source.mjs',
    'node_modules/next/dist/bin/next',
    'start',
    '-H',
    host,
    '-p',
    '3198',
  ],
  { stdio: 'inherit' },
)
const wd = spawn('WebKitWebDriver', ['--port=9535', '--host=' + host], { stdio: 'inherit' })
const cutoff = Math.floor(Date.now() / 1000) - 60
// The audited synthetic cohort has different real sort orders. Fixture 1
// earns $400 without buys and Fixture 3 earns $100 on $50 of purchases.
const { frame: sample } = cohort()
const boards = await Promise.all(
  periods.map(async (period) => {
    const frame = {
      ...sample,
      stream: streamFor(period),
      start: periodStart({ window: period, end: cutoff }),
      cutoff,
      generation: cutoff + 5,
      expires: cutoff + shelfLife(period),
      body: {
        ...sample.body,
        period,
        results: sample.body.results.map((r) => ({
          ...r,
          name: period + ' ' + r.name,
          checked: cutoff + 5,
        })),
      },
    }
    assert.ok(validRankings(frame))
    return { status: 'VERIFIED', frame, digest: await fingerprint(frame) }
  }),
)
let session = '',
  verified = false
let signals = 0,
  unexpected = 0
const server = createServer((req, res) => {
  const action = new URL(req.url, 'http://localhost').searchParams.get('action')
  if (req.method !== 'GET' || req.url.startsWith('/api/paper')) unexpected++
  if (verified && action === 'verification') {
    res
      .writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify(boards))
    return
  }
  if (action === 'signals') signals++
  const forward = request(
    {
      hostname: host,
      port: 3198,
      path: req.url,
      headers: { ...req.headers, host: host + ':3198' },
      method: req.method,
    },
    (reply) => {
      res.writeHead(reply.statusCode, reply.headers)
      reply.pipe(res)
    },
  )
  forward.on('error', () => res.writeHead(503).end())
  req.pipe(forward)
})
async function command(path, body, method = 'POST') {
  const response = await fetch(driver + session + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  })
  const { value } = await response.json()
  if (!response.ok) throw Error(value.error + ' ' + value.message)
  return value
}
const execute = (script, ...args) => command('/execute/sync', { script, args })
// Classic WebDriver can install listeners once the document has loaded.
const listen = () =>
  execute(`
    window.smokeErrors = []
    addEventListener('error', () => window.smokeErrors.push('error'))
    addEventListener('unhandledrejection', () => window.smokeErrors.push('unhandledrejection'))
  `)
const checkErrors = async () => assert.deepEqual(await execute('return window.smokeErrors'), [])
async function until(fn, label) {
  const end = Date.now() + 15000
  do {
    const value = await fn()
    if (value) return value
    await delay(100)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + label)
}
const click = (name) =>
  until(
    () =>
      execute(
        `const el=Array.from(document.querySelectorAll("button")).find(e=>
  (e.getAttribute("aria-label")||e.innerText).trim()===arguments[0] && !e.disabled && e.getClientRects().length);
  if(el)el.click(); return !!el;`,
        name,
      ),
    name,
  )
const contains = (selector, text) =>
  until(
    () =>
      execute(
        `return Array.from(document.querySelectorAll(arguments[0]))
  .some(e=>e.innerText.includes(arguments[1]))`,
        selector,
        text,
      ),
    selector + ' ' + text,
  )
const ranking = (metric, period, id) => {
  const rate = metric === '收益率榜'
  return until(
    () =>
      execute(
        `const [metric, period, first, value, count] = arguments
        const selected = (selector, label) => {
          const buttons = document.querySelectorAll(selector + ' button[aria-pressed="true"]')
          return buttons.length === 1 && buttons[0].innerText.trim() === label
        }
        const rows = document.querySelectorAll('.rank-row')
        const row = rows[0]
        return selected('.major', metric) && selected('.periods', period) &&
          document.querySelector('.verification-strip b')?.innerText === '可信榜 · 已独立验证' &&
          rows.length === count && row.querySelector('.place')?.textContent === '1' &&
          row.querySelector('.identity b')?.textContent === first &&
          row.children[2]?.querySelector('strong')?.textContent === value`,
        metric,
        period,
        id + (rate ? ' Fixture 3' : ' Fixture 1'),
        rate ? '+200.00%' : '+$400.00',
        rate ? 3 : 4,
      ),
    metric + ' ' + period + ' first ranked wallet',
  )
}
const fits = async () => {
  const [width, overflow] = await execute(
    'return [innerWidth,document.documentElement.scrollWidth-innerWidth]',
  )
  assert.ok(overflow <= 0, 'horizontal overflow of ' + overflow + ' at ' + width)
  return width
}
try {
  server.listen(0, host)
  await once(server, 'listening')
  const url = 'http://' + host + ':' + server.address().port + '/'
  await until(
    () =>
      fetch(url)
        .then((r) => r.ok)
        .catch(() => false),
    'Next',
  )
  const started = await command('/session', {
    capabilities: {
      alwaysMatch: { browserName: 'MiniBrowser', 'webkitgtk:browserOptions': { args: ['--automation'] } },
    },
  })
  session = '/session/' + started.sessionId
  const sizes = []
  await command('/window/rect', { width: 1200, height: 840 })
  await command('/url', { url })
  await listen()
  await contains('.rank-row', 'Birch')
  await contains('.verification-strip', '未经独立验证')
  assert.equal(await execute('return typeof window.ethereum'), 'undefined')
  sizes.push(await fits())
  await click('切换主题')
  assert.equal(await execute('return document.documentElement.classList.contains("dark")'), true)
  await click('收益率榜')
  await contains('.rank-row', 'Atlas')
  await click('收藏 Atlas')
  await click('查看 Atlas 详情')
  await contains('.trades', 'Coastal wind')
  await click('当前持仓')
  await contains('.positions', 'Demo weather market')
  await click('历史操作')
  await contains('.operation', '卖出')
  await command('/window/rect', { width: 390, height: 840 })
  sizes.push(await fits())
  await click('我的收藏')
  await contains('.saved', 'Atlas')
  await click('钱包榜')
  assert.equal(signals, 0)
  await click('模拟跟单 Birch')
  await contains('.order-readiness', '暂无已核验订单数据')
  await click('保存模拟计划')
  await contains('.summary', 'Birch')
  await contains('.summary', '等待数据')
  await click('暂停跟单')
  await contains('.summary', '已暂停')
  await checkErrors()
  verified = true
  await command('/refresh', {})
  await listen()
  await ranking('收益额榜', '30天', 'month')
  for (const m of ['收益率榜', '收益额榜']) {
    await click(m)
    for (const [p, id] of [
      ['24小时', 'day'],
      ['7天', 'week'],
      ['全部', 'all'],
      ['30天', 'month'],
    ]) {
      await click(p)
      await ranking(m, p, id)
      await fits()
    }
  }
  await command('/window/rect', { width: 1200, height: 840 })
  if (await execute('return document.documentElement.classList.contains("dark")')) await click('切换主题')
  assert.equal(await execute('return document.documentElement.classList.contains("dark")'), false)
  await click('查看官方参考')
  await contains('.rank-row', 'Birch')
  await click('返回可信榜')
  await ranking('收益额榜', '30天', 'month')
  await click('我的跟单')
  await contains('.summary', '已暂停')
  assert.equal(unexpected, 0)
  await checkErrors()
  console.log(
    JSON.stringify({
      engine: started.capabilities.browserName,
      version: started.capabilities.browserVersion,
      sizes,
      zone: await execute('return Intl.DateTimeFormat().resolvedOptions().timeZone'),
      signals,
      unexpected,
      interactionErrors: 0,
      synthetic: true,
      scope:
        'guest,reference,verified,detail,positions,history,favorite,simulation,pause,reload,theme,8 switches',
    }),
  )
} catch (e) {
  if (session)
    console.error((await execute('return document.body.innerText').catch(() => '')).slice(0, 800))
  throw e
} finally {
  if (session) await command('', undefined, 'DELETE').catch(() => {})
  wd.kill()
  next.kill()
  server.close()
  server.closeAllConnections()
}
