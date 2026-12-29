import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { createServer } from 'node:https'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, firefox, webkit } from '@playwright/test'
import { browserLaunch } from '../browser-launch.mjs'
import { openStore } from '../../scripts/vps.mjs'
import worker from '../../dist/server/index.js'
import { account, depth, intercept, lot, strategy, target } from './fixtures.mjs'
import { key } from '../../src/types/model.ts'

const origin = 'https://oddsflock.invalid'
const button = (p, name) => p.getByRole('button', { name, exact: true })
const ready = (p) => button(p, '我的账户').waitFor()
const now = () => Math.floor(Date.now() / 1000)

async function setup(t, engine, width = 1440) {
  const db = openStore(':memory:')
  const p = strategy(11, now() - 600)
  const wallet = (count) => {
    const a = account(p)
    a.lots.push(lot(p, '1', count))
    a.cash -= a.lots[0].cost
    return JSON.stringify(a)
  }
  const cookie = randomBytes(32).toString('hex')
  await db
    .prepare("INSERT INTO paper_accounts(owner,email_tag,created,portfolio) VALUES('sample','tag',1,?)")
    .bind(wallet(50))
    .all()
  await db
    .prepare("INSERT INTO paper_sessions VALUES(?,'sample',?,'mock',?)")
    .bind(createHash('sha256').update(cookie).digest('hex'), origin, now() + 600)
    .all()
  for (const i of [11, 12]) {
    await db
      .prepare("INSERT INTO paper_favorites VALUES('sample',?,?,1)")
      .bind(key(target(i)), JSON.stringify(target(i)))
      .all()
  }
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-qa-tls-'))
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const privateKey = join(dir, 'test.key')
  const cert = join(dir, 'test.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      privateKey,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
    ],
    { stdio: 'ignore' },
  )
  const browser = await engine.launch(browserLaunch(engine.name()))
  t.after(() => browser.close())
  const context = await browser.newContext({
    viewport: { width, height: 860 },
    serviceWorkers: 'block',
    ignoreHTTPSErrors: true,
  })
  const events = { posts: [], external: 0, boards: 0, onReply: null }
  const mailbox = new Map()
  const mail = {
    ODDSFLOCK_MAIL_URL: 'https://script.google.com/macros/s/test/exec',
    ODDSFLOCK_MAIL_SECRET: randomBytes(32).toString('hex'),
  }
  let local
  const server = createServer(
    { key: readFileSync(privateKey), cert: readFileSync(cert) },
    async (req, res) => {
      try {
        const headers = { ...req.headers, host: new URL(origin).host }
        if (headers.origin === local) headers.origin = origin
        const url = new URL(req.url, origin)
        if (url.pathname === '/api/v4/discover/') {
          if (url.searchParams.get('action') === 'board') events.boards++
          const json = {
            at: now(),
            source: url.searchParams.get('source'),
            window: url.searchParams.get('window'),
            formula: 'buys-v1',
            cutoff: Math.floor(now() / 3600) * 3600,
            sample: 1,
            total: 1,
            rows: [
              {
                ...target(11),
                pnl: 5,
                roi: 0.5,
                cost: 10,
                rank: 1,
                roiRank: 1,
                trend: [0, 5],
                count: 2,
                accuracy: 0.5,
              },
            ],
          }
          const cutoff = json.cutoff
          const days = { day: 1, week: 7, month: 30 }
          json.excluded = {}
          json.rows[0].proof = {
            start: cutoff - days[json.window] * 86400,
            cutoff,
            openingMicro: 0,
            closingMicro: 5e6,
            buyMicro: 10e6,
            buyCount: 1,
            verifiedPages: 1,
            pages: [{ count: 1, amount: 10e6, digest: 'a'.repeat(64) }],
          }
          json.snapshot = createHash('sha256').update(JSON.stringify(json)).digest('hex')
          if (events.corrupt === 'amount') json.rows[0].cost = 1
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(json))
          return
        }
        let body = ''
        for await (const bytes of req) body += bytes.toString()
        const action = body ? JSON.parse(body).action : null
        if (action) events.posts.push(action)
        const response = await worker.fetch(
          new Request(url, {
            headers,
            method: req.method,
            body: body || undefined,
          }),
          { DB: db, ...mail },
        )
        if (events.onReply) await events.onReply(action)
        res.writeHead(response.status, Object.fromEntries(response.headers))
        res.end(Buffer.from(await response.arrayBuffer()))
      } catch {
        res.writeHead(500).end()
      }
    },
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  local = 'https://127.0.0.1:' + server.address().port
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  intercept(t, (url, init) => {
    if (url.href === mail.ODDSFLOCK_MAIL_URL && init.method === 'POST') {
      const { email, code, id } = JSON.parse(JSON.parse(init.body).message)
      if (!email.endsWith('@example.invalid')) throw Error('Expected a synthetic mailbox')
      mailbox.set(email, code)
      return { ok: true, id }
    }
    if (url.hostname === 'clob.polymarket.com') return [depth()]
  })
  await context.addCookies([
    {
      name: '__Host-oddsflock',
      value: cookie,
      url: local + '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])
  await context.addInitScript(
    (legacy) => {
      const log = () => sessionStorage.setItem('provider', 'called')
      Object.defineProperty(window, 'ethereum', { get: log })
      window.addEventListener('eip6963:requestProvider', log)
      localStorage.setItem('oddsflock.discovery.1', JSON.stringify(legacy))
    },
    { stars: [target(999)], books: [], alerts: [] },
  )
  context.on('request', (req) => {
    if (new URL(req.url()).origin !== local) events.external++
  })
  const open = async (clock = false) => {
    const page = await context.newPage()
    page.setDefaultTimeout(6000)
    if (clock) await page.clock.install()
    await page.goto(local)
    await ready(page)
    return page
  }
  return { db, events, open, wallet, context, mailbox }
}

for (const engine of [chromium, firefox, webkit]) {
  test(
    'B1 ' + engine.name() + ': returning user, mobile layout, no provider and no implicit import',
    async (t) => {
      const { events, open, db } = await setup(t, engine, 390)
      const page = await open()
      await page.getByTestId('rank-row').first().waitFor()
      await button(page, '我的收藏').click()
      await button(page, '取消收藏 Sample 11').waitFor()
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
        false,
      )
      await page.reload()
      await ready(page)
      assert.equal(await page.evaluate(() => sessionStorage.getItem('provider')), null)
      assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM paper_favorites').first()).n, 2)
      assert.equal(events.external, 0)
      assert.deepEqual(events.posts, [])
    },
  )

  test('B2 ' + engine.name() + ': manual close must honor the quantity actually confirmed', async (t) => {
    const { db, open, wallet } = await setup(t, engine)
    const page = await open()
    await button(page, '我的跟单').click()
    await button(page, '手动平仓').click()
    await page.getByText(/最多 50 份/).waitFor()
    // An independent background fill doubles the position while the modal is open.
    await db.prepare('UPDATE paper_accounts SET revision=1,portfolio=?').bind(wallet(100)).all()
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll('.strategy small')).some((el) =>
        el.textContent.includes('100 份'),
      ),
    )
    assert.equal(await button(page, '确认平仓').isDisabled(), true)
    await page.getByText(/账户已更新，请关闭弹窗后重新核对持仓/).waitFor()
    const state = await db.prepare('SELECT portfolio FROM paper_accounts').first()
    const remaining = JSON.parse(state.portfolio).lots[0]?.shares ?? 0
    assert.equal(remaining, 100e6)
    await button(page, '关闭').click()
    await button(page, '手动平仓').click()
    await page.getByText(/最多 100 份/).waitFor()
    const finished = page.waitForResponse(
      (r) => r.url().endsWith('/api/paper/') && r.request().method() === 'POST',
    )
    await button(page, '确认平仓').click()
    const response = await finished
    assert.equal(response.status(), 200)
    const updated = await response.json()
    assert.equal(updated.account.lots.length, 0)
    assert.equal(updated.account.cash, 990e6)
    assert.equal(updated.account.realized, -10e6)
    assert.equal(updated.history[0].shares, 100e6)
    assert.equal(updated.history[0].basis, 50e6)
  })
}

test('B3: an old in-flight favorite response cannot restore the profile after cross-tab logout', async (t) => {
  const { events, open, db } = await setup(t, chromium)
  const other = await open()
  const main = await open()
  await button(main, '我的收藏').click()
  const held = Promise.withResolvers()
  const started = Promise.withResolvers()
  t.after(() => held.resolve())
  events.onReply = async (action) => {
    if (action !== 'favorite') return
    started.resolve()
    await held.promise
  }
  const late = main.waitForResponse(
    (r) => r.url().endsWith('/api/paper/') && r.request().method() === 'POST',
  )
  await button(main, '取消收藏 Sample 11').click()
  await Promise.race([started.promise, late.then(() => assert.fail('reply was not held'))])
  await button(other, '我的账户').click()
  await button(other, '退出登录').click()
  await button(other, '登录 / 注册').waitFor()
  await button(main, '登录后查看收藏').waitFor()
  assert.equal((await db.prepare('SELECT count(*) AS n FROM paper_sessions').first()).n, 0)
  held.resolve()
  await late
  // Give React a render after the response. The old tab never regains a valid cookie.
  await main.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  )
  const stale = await button(main, '取消收藏 Sample 12').isVisible()
  assert.equal(stale, false, 'A logged-out tab rendered a previous favorite from the delayed response')
})

test('B4: a second visible star click while saving the first is disabled or persisted', async (t) => {
  const { events, open, db } = await setup(t, chromium)
  const page = await open()
  await button(page, '我的收藏').click()
  const held = Promise.withResolvers()
  const started = Promise.withResolvers()
  t.after(() => held.resolve())
  events.onReply = async (action) => {
    if (action !== 'favorite') return
    started.resolve()
    await held.promise
  }
  await button(page, '取消收藏 Sample 11').click()
  await started.promise
  const second = button(page, '取消收藏 Sample 12')
  const enabled = await second.isEnabled()
  if (enabled) await second.click()
  held.resolve()
  await button(page, '取消收藏 Sample 11').waitFor({ state: 'hidden' })
  if (enabled) {
    await button(page, '取消收藏 Sample 12')
      .waitFor({ state: 'hidden', timeout: 1000 })
      .catch(() => {})
    const saved = await db.prepare('SELECT count(*) AS n FROM paper_favorites').first()
    assert.equal(saved.n, 0, 'One of two enabled clicks was silently dropped')
  }
})

test('B5: after seven idle hours the board must refresh or become visibly stale on focus', async (t) => {
  const { events, open } = await setup(t, chromium)
  const p = await open(true)
  await p.getByTestId('rank-row').first().waitFor()
  const count = events.boards
  assert.ok(count > 0)
  await p.clock.fastForward(7 * 3600000)
  const updated = p.waitForResponse((r) => r.url().includes('/api/paper/'))
  await p.evaluate(() => window.dispatchEvent(new Event('focus')))
  await updated
  await p.clock.fastForward(5000)
  const ranking = await p.locator('.ranking').innerText()
  const stale = /过期|旧快照|上次快照|刷新失败|重新加载|数据延迟/.test(ranking)
  assert.ok(
    events.boards > count || stale || !(await p.getByTestId('rank-row').count()),
    'Account data refreshed on focus but the visible board did not request a new snapshot or warn',
  )
})

test('B6: an offline tab retires an old bid and clears a private dialog at session expiry', async (t) => {
  const { open, db, context, wallet } = await setup(t, chromium)
  const a = JSON.parse(wallet(50))
  a.lots[0].marked = now()
  a.lots[0].liquid = { shares: 50e6, amount: 20e6 }
  await db.prepare('UPDATE paper_accounts SET portfolio=?').bind(JSON.stringify(a)).all()
  const p = await open(true)
  await button(p, '我的跟单').click()
  await p.locator('.assets').getByText('$995.00', { exact: true }).waitFor()
  await p.getByText(/按已见买盘可卖/).waitFor()
  await context.setOffline(true)
  await p.clock.fastForward(124000)
  await p.locator('.assets').getByText('待估值', { exact: true }).waitFor()
  assert.equal(await p.getByText(/按已见买盘可卖/).count(), 0)
  await button(p, '调整参数').click()
  await p.getByRole('dialog').getByLabel('每笔买入').fill('312.45')
  await p.clock.fastForward(486000)
  await button(p, '我的账户').waitFor({ state: 'hidden' })
  await p.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.equal(await p.locator('.unified').count(), 0)
  assert.equal(await p.locator('input[value="312.45"]').count(), 0)
})
test('B7: a stale adjustment dialog cannot save settings on a changed account', async (t) => {
  const { open, db, events } = await setup(t, chromium)
  const p = await open()
  await button(p, '我的跟单').click()
  await button(p, '调整参数').click()
  await p.getByRole('dialog').getByLabel('每笔买入').fill('18')
  await db.prepare('UPDATE paper_accounts SET revision=revision+1').all()
  await p.evaluate(() => window.dispatchEvent(new Event('focus')))
  await p.getByText(/请重新打开调整窗口/).waitFor()
  assert.equal(await button(p, '保存调整').isDisabled(), true)
  assert.deepEqual(events.posts, [])
})
test('B8: storage fallback notifies other tabs without exposing a session or email', async (t) => {
  const { open, context } = await setup(t, chromium)
  await context.addInitScript(() =>
    Object.defineProperty(window, 'BroadcastChannel', { value: undefined }),
  )
  const a = await open(),
    b = await open()
  await button(a, '我的跟单').click()
  await button(a, '手动平仓').click()
  await button(b, '我的账户').click()
  await button(b, '退出登录').click()
  await a.getByRole('dialog').waitFor({ state: 'hidden' })
  await button(a, '我的账户').waitFor({ state: 'hidden' })
  const marker = await a.evaluate(() => localStorage.getItem('oddsflock.session-change'))
  assert.match(marker, /^[a-f0-9-]{36}$/)
})

test('B9: a mismatched board digest cannot replace a verified board or be displayed on first visit', async (t) => {
  const { events, open } = await setup(t, chromium)
  events.corrupt = 'amount'
  const p = await open()
  const retry = button(p, '重新加载')
  await retry.waitFor()
  assert.equal(await p.getByTestId('rank-row').count(), 0)
  events.corrupt = ''
  await retry.click()
  await p.getByTestId('rank-row').first().waitFor()
  const digest = await p.locator('.summary-line samp').textContent()
  assert.match(digest, /^[0-9a-f]{64}$/)
  events.corrupt = 'amount'
  await p.evaluate(() => window.dispatchEvent(new Event('online')))
  await retry.waitFor()
  assert.equal(await p.getByTestId('rank-row').count(), 1)
  assert.equal(await p.locator('.summary-line samp').textContent(), digest)
  assert.match(await p.locator('.ranking').innerText(), /上次成功的快照/)
})

for (const engine of [chromium, firefox, webkit]) {
  test(
    'B10 ' +
      engine.name() +
      ': switching accounts supersedes an old favorite through logout, OTP login and reload',
    async (t) => {
      const { db, open, events, mailbox } = await setup(t, engine)
      const other = await open()
      const a = await open()
      await button(a, '我的收藏').click()
      const started = Promise.withResolvers()
      const held = Promise.withResolvers()
      t.after(() => held.resolve())
      events.onReply = async (action) => {
        if (action === 'favorite') {
          started.resolve()
          await held.promise
        }
      }
      const late = a.waitForResponse(
        (r) => r.url().endsWith('/api/paper/') && r.request().method() === 'POST',
        // This reply is deliberately held through logout and an entire second login.
        { timeout: 30000 },
      )
      await button(a, '取消收藏 Sample 11').click()
      await Promise.race([started.promise, late.then(() => assert.fail('expected a held response'))])
      events.onReply = null
      await button(other, '我的账户').click()
      await button(other, '退出登录').click()
      await button(a, '登录后查看收藏').waitFor()
      const email = 'second@example.invalid'
      await button(other, '登录 / 注册').click()
      const dialog = other.getByRole('dialog')
      await dialog.getByLabel('邮箱地址').fill(email)
      await button(dialog, '发送验证码').click()
      await dialog.getByText(/验证码已发送/).waitFor()
      assert.equal(mailbox.size, 1)
      await dialog.getByLabel('邮箱验证码').fill(mailbox.get(email))
      await button(dialog, '登录 / 注册').click()
      await ready(other)
      await ready(a)
      await a.getByText(/点击榜单名称旁的星标/).waitFor()
      held.resolve()
      const old = await late
      assert.equal(old.status(), 200)
      await old.finished()
      await a.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      )
      assert.equal(await button(a, '取消收藏 Sample 12').count(), 0)
      await button(a, '我的账户').click()
      await a.getByText('s***@example.invalid', { exact: true }).waitFor()
      await button(a, '关闭').click()
      await button(a, '我的跟单').click()
      assert.equal(await button(a, '手动平仓').count(), 0)
      await button(a, '钱包榜').click()
      await button(a, '收藏 Sample 11').first().click()
      await button(a, '取消收藏 Sample 11').first().waitFor()
      await a.reload()
      await ready(a)
      await button(a, '我的收藏').click()
      await button(a, '取消收藏 Sample 11').waitFor()
      assert.equal(await button(a, '取消收藏 Sample 12').count(), 0)
      const rows = await db
        .prepare(
          "SELECT a.owner='sample' AS prior, a.portfolio, f.target FROM paper_accounts a LEFT JOIN paper_favorites f ON f.owner=a.owner ORDER BY prior",
        )
        .all()
      assert.deepEqual(
        rows.results.map((r) => [r.prior, JSON.parse(r.portfolio).lots.length, r.target]),
        [
          [0, 0, key(target(11))],
          [1, 1, key(target(12))],
        ],
      )
      assert.deepEqual(events.posts, ['favorite', 'logout', 'send', 'verify', 'favorite'])
      assert.equal(events.external, 0)
    },
  )
}

for (const engine of [chromium, firefox, webkit]) {
  test(
    'B11 ' + engine.name() + ': all eight verified periods render while active reads are blocked',
    async (t) => {
      const { context, open } = await setup(t, engine)
      const cases = [
        ['wallet', 'month', '30天', 30],
        ['wallet', 'day', '24小时', 1],
        ['wallet', 'week', '7天', 7],
        ['wallet', 'all', '全部', 0],
        ['agent', '30d', '30天'],
        ['agent', '7d', '7天'],
        ['agent', '90d', '90天'],
        ['agent', '1y', '1年'],
      ]
      const boards = cases.map(([source, window, , days], i) => {
        const at = now(),
          step = days === 0 ? 86400 : 3600
        const cutoff = source === 'wallet' ? at - (at % step) : at
        const row = {
          ...target(11 + i),
          name: 'Period ' + window,
          source,
          pnl: 5,
          cost: 10,
          roi: 0.5,
          rank: 1,
          roiRank: 1,
          trend: [0, 5],
          count: 2,
          accuracy: 0.5,
        }
        if (source === 'wallet')
          row.proof = {
            start: days ? cutoff - days * 86400 : 0,
            cutoff,
            openingMicro: 0,
            closingMicro: 5e6,
            buyMicro: 10e6,
            buyCount: 1,
            verifiedPages: 1,
            pages: [{ count: 1, amount: 10e6, digest: 'a'.repeat(64) }],
          }
        const body = {
          source,
          window,
          at,
          cutoff,
          formula: source === 'wallet' ? 'buys-v1' : 'olas-v1',
          rows: Array.from({ length: 100 }, (_, j) => ({
            ...row,
            address: target(100 + j).address,
            trend: Array.from({ length: 64 }, (_, k) => (5 * k) / 63),
          })),
          sample: source === 'wallet' ? 1000 : 100,
          total: source === 'wallet' ? 1000 : 100,
          excluded: source === 'wallet' ? { 尚未核验: 900 } : {},
        }
        if (source === 'wallet')
          body.profitRows = Array.from({ length: 100 }, (_, j) => ({
            ...target(300 + j),
            name: 'Period ' + window + ' profit',
            pnl: 100 - j,
            rank: j + 1,
            roi: null,
            cost: null,
            accuracy: null,
            count: null,
            trend: [],
          }))
        return {
          ...body,
          snapshot: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
          stale: false,
        }
      })
      let hits = 0
      await context.route('**/api/v4/discover/**', async (route) => {
        const action = new URL(route.request().url()).searchParams.get('action')
        if (action === 'preload') {
          hits++
          return route.fulfill({ json: boards })
        }
        if (action === 'board') return route.fulfill({ status: 202, headers: { 'Retry-After': '10' } })
        return route.fulfill({ status: 503 })
      })
      const page = await open()
      const times = []
      for (const [source, period, label] of cases) {
        if (period === '30d') await button(page, 'Agent 榜').click()
        const start = Date.now()
        await button(page, label).click()
        await page
          .getByTestId('rank-row')
          .filter({ hasText: 'Period ' + period })
          .first()
          .waitFor({ timeout: 1500 })
        times.push(Date.now() - start)
        assert.equal(await page.getByTestId('rank-row').count(), 7)
        if (source === 'wallet') {
          const top = page.getByTestId('rank-row').first()
          assert.match(await top.innerText(), /profit/)
          await button(page, '收益率榜').click()
          assert.doesNotMatch(await top.innerText(), /profit/)
          await button(page, '收益额榜').click()
        }
      }
      assert.equal(hits, 1)
      console.log('PRELOAD', engine.name(), JSON.stringify(times))
    },
  )
}
