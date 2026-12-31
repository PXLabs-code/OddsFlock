import assert from 'node:assert/strict'
import { publishOrder } from '../unit/reconciliation-orders.ts'
import test from 'node:test'
import { randomBytes } from 'node:crypto'
import { openStore } from '../../scripts/vps.mjs'
import { accountApi, tick } from '../../src/features/portfolio/account-api.ts'
import { key } from '../../src/types/model.ts'
import { account, activity, depth, intercept, lot, page, rules, strategy, target } from './fixtures.mjs'

const site = 'https://oddsflock.invalid'
function setup(t, fixture = {}) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  const mail = new Map()
  const env = {
    DB: db,
    ODDSFLOCK_MAIL_URL: 'https://script.google.com/macros/s/test/exec',
    ODDSFLOCK_MAIL_SECRET: randomBytes(32).toString('hex'),
    ODDSFLOCK_MAIL_DAILY_LIMIT: fixture.dailyLimit,
  }
  intercept(t, (url, init) => {
    if (url.hostname === 'clob.polymarket.com') return fixture.quote?.() ?? [depth()]
    if (url.pathname === '/v2/activity' && fixture.feed) return fixture.feed(url)
    if (url.host !== 'script.google.com') throw Error('Unexpected request')
    const { email, code, id } = JSON.parse(JSON.parse(init.body).message)
    mail.set(email, code)
    if (fixture.deliveryDown) return new Response(null, { status: 503 })
    return { id, ok: true }
  })
  const api = async (body, cookie = '', store = db) => {
    const response = await accountApi(
      new Request(site + '/api/paper/', {
        method: body ? 'POST' : 'GET',
        headers: { 'X-OddsFlock': 'account', 'content-type': 'application/json', origin: site, cookie },
        body: body ? JSON.stringify(body) : undefined,
      }),
      { ...env, DB: store },
      site,
    )
    assert.match(response.headers.get('cache-control'), /no-store/)
    return {
      status: response.status,
      data: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
      retry: response.headers.get('retry-after'),
    }
  }
  const login = async (n) => {
    const email = 'test' + n + '@example.invalid'
    assert.equal((await api({ action: 'send', email })).status, 200)
    const auth = await api({ action: 'verify', email, code: mail.get(email) })
    assert.equal(auth.status, 200)
    const read = async (store) => (await api(undefined, auth.cookie, store)).data
    const { sessionId } = await read()
    const send = (body) => api({ sessionId, ...body }, auth.cookie)
    return { read, send, sessionId, cookie: auth.cookie }
  }
  return { db, api, login, mail }
}

test('A1: OTP expiry, fifth attempt, resend cooldown, one-time use and session expiration', async (t) => {
  const { api, mail } = setup(t)
  let time = Date.now()
  t.mock.method(Date, 'now', () => time)
  const email = 'synthetic@example.invalid'
  const send = () => api({ action: 'send', email })
  const verify = (code) => api({ action: 'verify', code, email })
  assert.equal((await send()).status, 200)
  const first = mail.get(email)
  time += 59000
  assert.equal((await send()).status, 429)
  time += 541000
  assert.equal((await verify(first)).status, 403)
  assert.equal((await send()).status, 200)
  const second = mail.get(email)
  const wrong = String((Number(second) + 1) % 1000000).padStart(6, '0')
  for (let i = 0; i < 5; i++) assert.equal((await verify(wrong)).status, 403)
  assert.equal((await verify(second)).status, 403)
  time += 60000
  assert.equal((await send()).status, 200)
  const latest = mail.get(email)
  const receipts = await Promise.all(Array.from({ length: 4 }, () => verify(latest)))
  assert.deepEqual(receipts.map((r) => r.status).sort(), [200, 403, 403, 403])
  const { cookie } = receipts.find((r) => r.status === 200)
  assert.equal((await api(undefined, cookie)).data.status, 'active')
  time += 7 * 86400000
  assert.equal((await api(undefined, cookie)).data.status, 'anonymous')
})

test('A2: two verified users cannot mix favorites, strategy state or history, including stale tabs', async (t) => {
  const { login, api, db } = setup(t)
  const [a, b] = await Promise.all([login(1), login(2)])
  const save = (i) => ({ action: 'favorite', enabled: true, target: target(i) })
  await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? b : a).send(save(i + 1))))
  assert.equal((await api({ ...save(100), sessionId: a.sessionId }, b.cookie)).status, 409)
  const follow = { action: 'follow', revision: 0, target: target(1), rules }
  const concurrent = await Promise.all(Array.from({ length: 16 }, () => a.send(follow)))
  assert.equal(concurrent.filter((r) => r.status === 200).length, 1)
  assert.equal(concurrent.filter((r) => r.status === 409).length, 15)
  const [x, y] = await Promise.all([a.read(), b.read()])
  assert.equal(x.stars.length, 10)
  assert.equal(y.stars.length, 10)
  assert.equal(
    x.stars.some((f) => y.stars.some((other) => key(f) === key(other))),
    false,
  )
  assert.equal(x.account.plans.length, 1)
  assert.equal(y.account.plans.length, 0)
  assert.equal(x.account.cash, rules.capital * 1e6)
  assert.equal(y.account.cash, 0)
  await db
    .prepare(
      "INSERT INTO paper_history(owner,recorded,entries) SELECT owner,22,'[{}]' FROM paper_accounts WHERE revision=1",
    )
    .all()
  assert.equal((await a.read()).history.length, 1)
  assert.equal((await b.read()).history.length, 0)
  await a.send({ action: 'logout' })
  assert.equal((await a.read()).status, 'anonymous')
  assert.equal((await a.send(save(99))).status, 401)
  assert.equal((await b.read()).stars.length, 10)
})

test('A3: favorite 501 must report the capacity limit, never return success without saving', async (t) => {
  const { login, db } = setup(t)
  const a = await login(3)
  const { owner } = await db.prepare('SELECT owner FROM paper_accounts').first()
  await db.batch(
    Array.from({ length: 500 }, (_, i) => {
      const item = target(i + 1)
      return db
        .prepare('INSERT INTO paper_favorites VALUES(?,?,?,1)')
        .bind(owner, key(item), JSON.stringify(item))
    }),
  )
  const existing = await a.send({ action: 'favorite', target: target(1), enabled: true })
  assert.equal(existing.status, 200)
  const result = await a.send({ action: 'favorite', target: target(501), enabled: true })
  assert.equal((await a.read()).stars.length, 500)
  assert.ok(
    result.status >= 400 && result.status < 500,
    'New favorite was lost with HTTP ' + result.status,
  )
  assert.equal(result.status, 409)
  assert.match(result.data.error, /500/)
  assert.equal((await a.send({ action: 'favorite', target: target(1), enabled: false })).status, 200)
  const replacement = await a.send({ action: 'favorite', target: target(501), enabled: true })
  assert.equal(replacement.status, 200)
  assert.equal(replacement.data.stars.length, 500)
  assert.ok(replacement.data.stars.some((r) => key(r) === key(target(501))))
})

async function withLot(t, fixture) {
  const { login, db } = setup(t, fixture)
  const a = await login(4)
  const p = strategy(4)
  const portfolio = account(p)
  portfolio.lots.push(lot(p))
  portfolio.cash -= portfolio.lots[0].cost
  await db.prepare('UPDATE paper_accounts SET portfolio=?').bind(JSON.stringify(portfolio)).all()
  const close = () =>
    a.send({ action: 'close', id: key(p.target), asset: '1', revision: 0, maxShares: 50e6 })
  return { a, db, close }
}

test('A4: account and history commit or roll back together, including a failed history write', async (t) => {
  const { a, db, close } = await withLot(t)
  await db
    .prepare(
      "CREATE TEMP TRIGGER reject_line BEFORE INSERT ON paper_history BEGIN SELECT RAISE(ABORT,'fixture'); END",
    )
    .all()
  const before = await a.read()
  assert.equal((await close()).status, 503)
  const after = await a.read()
  assert.deepEqual(after.account, before.account)
  assert.equal(after.revision, before.revision)
  assert.deepEqual(after.history, before.history)
  await db.prepare('DROP TRIGGER reject_line').all()
  const results = await Promise.all([close(), close()])
  assert.deepEqual(results.map((x) => x.status).sort(), [200, 409])
  const done = await a.read()
  assert.equal(done.account.cash, 995e6)
  assert.equal(done.history.length, 1)
  assert.equal(done.revision, 1)
})

test('A5: a concurrent close must never pair an old portfolio with a new history entry', async (t) => {
  const { a, db, close } = await withLot(t)
  // Commit as soon as the first read releases the database. A transactional
  // batch must return a complete older snapshot even with a delayed response.
  let interleaved = false
  const wrapper = {
    ...db,
    async batch(statements) {
      const result = await db.batch(statements)
      if (!interleaved) {
        interleaved = true
        assert.equal((await close()).status, 200)
      }
      return result
    },
    prepare(sql) {
      const statement = db.prepare(sql)
      if (!sql.startsWith('SELECT owner,revision,portfolio')) return statement
      return {
        bind(...args) {
          const bound = statement.bind(...args)
          return {
            ...bound,
            first: async () => {
              const row = await bound.first()
              if (!interleaved) {
                interleaved = true
                assert.equal((await close()).status, 200)
              }
              return row
            },
          }
        },
      }
    },
  }
  const response = await a.read(wrapper)
  assert.equal(interleaved, true)
  assert.equal(response.status, 'active')
  assert.equal((await a.read()).revision, 1)
  const snapshot = [response.revision, response.account.lots.length, response.history.length]
  assert.ok(
    ['0,1,0', '1,0,1'].includes(snapshot.join()),
    'Mixed revision, positions, history: ' + snapshot.join(),
  )
})

test('A6: a newly verified email may not log out an unrelated device session', async (t) => {
  const { login, db } = setup(t)
  const first = await login(5)
  await first.send({ action: 'favorite', target: target(5), enabled: true })
  await db.prepare('UPDATE paper_verification SET sent=sent-61').all()
  const second = await login(5)
  assert.ok(first.sessionId !== second.sessionId)
  assert.equal((await second.read()).stars.length, 1)
  await first.send({ action: 'logout' })
  assert.equal((await first.read()).status, 'anonymous')
  assert.equal((await second.read()).status, 'active')
})

test('A7: the 95-message global allowance limits actual delivery even on the 96th distinct registration', async (t) => {
  const { api, mail } = setup(t)
  const start = Date.now()
  let now = start
  t.mock.method(Date, 'now', () => now)
  const send = (i) => api({ action: 'send', email: 'sample' + i + '@example.invalid' })
  for (let i = 1; i <= 95; i++) {
    assert.equal((await send(i)).status, 200)
    now += 600000
  }
  assert.equal((await send(96)).status, 429)
  assert.equal(mail.size, 95)
  now = start + 86400000
  assert.equal((await send(96)).status, 200)
  assert.equal(mail.size, 96)
})

test('A8: a failed mail handoff cannot authenticate or create an account, successful retry can', async (t) => {
  const fixture = { deliveryDown: true }
  const { api, db, mail } = setup(t, fixture)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const email = 'failure@example.invalid'
  const issue = () => api({ action: 'send', email })
  const check = () => api({ action: 'verify', email, code: mail.get(email) })
  assert.equal((await issue()).status, 502)
  assert.equal((await check()).status, 403)
  assert.equal((await db.prepare('SELECT count(*) AS n FROM paper_accounts').first()).n, 0)
  now += 60000
  fixture.deliveryDown = false
  assert.equal((await issue()).status, 200)
  assert.equal((await check()).status, 200)
  assert.equal((await db.prepare('SELECT count(*) AS n FROM paper_accounts').first()).n, 1)
})

test('A9: changing an order size should not silently apply the new size to a previously published fill', async (t) => {
  const end = Math.floor(Date.now() / 1000)
  let now = end - 400
  t.mock.method(Date, 'now', () => now * 1000)
  const subject = target(23)
  const { login, db } = setup(t, { feed: () => page([activity(subject.address, end - 300)]) })
  const owner = await login(23)
  const first = await owner.send({
    action: 'follow',
    target: subject,
    rules: { ...rules, mode: 'fixed', value: 10 },
    revision: 0,
  })
  assert.equal(first.status, 200)
  now = end - 120
  const update = await owner.send({
    action: 'adjust',
    id: key(subject),
    rules: { ...rules, mode: 'fixed', value: 100 },
    revision: 1,
  })
  assert.equal(update.status, 200)
  now = end
  await publishOrder(db, subject.address, end, '1', 300)
  await tick(db)
  const after = await owner.read()
  assert.equal(after.revision, 3)
  assert.equal(after.history.length, 1)
  assert.equal(
    after.history[0].amount,
    10e6,
    'A pre-edit buy used the new order size of $' + after.history[0].amount / 1e6,
  )
})

test('A10: logout while a close is waiting for quotes invalidates that transaction', async (t) => {
  const heard = Promise.withResolvers(),
    quote = Promise.withResolvers()
  const { a, db, close } = await withLot(t, {
    quote: () => {
      heard.resolve()
      return quote.promise
    },
  })
  const before = await db.prepare('SELECT revision,portfolio,batch_id FROM paper_accounts').first()
  const finished = close()
  await heard.promise
  assert.equal((await a.send({ action: 'logout' })).status, 200)
  quote.resolve([depth()])
  const result = await finished
  assert.ok([401, 409].includes(result.status))
  assert.equal(result.data.account, undefined)
  assert.deepEqual(
    await db.prepare('SELECT revision,portfolio,batch_id FROM paper_accounts').first(),
    before,
  )
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM paper_history').first()).n, 0)
})

test('A11: quota overflow preserves the previously delivered code and the exact retry window', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { api, mail, db } = setup(t, { dailyLimit: '1' })
  const email = 'limit@example.invalid'
  assert.equal((await api({ action: 'send', email })).status, 200)
  const code = mail.get(email)
  now += 61000
  const denied = await api({ action: 'send', email })
  assert.equal(denied.status, 429)
  assert.equal(denied.retry, '86339')
  assert.equal((await api({ action: 'verify', email, code })).status, 200)
  assert.equal(
    (await db.prepare("SELECT hits FROM paper_mail_limits WHERE bucket='mail-total'").first()).hits,
    1,
  )
  assert.equal((await db.prepare('SELECT sends FROM paper_verification').first()).sends, 1)
})
test('A12: concurrent reservations respect the configured quota with no unissued challenges', async (t) => {
  const { api, mail, db } = setup(t, { dailyLimit: '3' })
  const batch = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      api({ action: 'send', email: 'parallel' + i + '@example.invalid' }),
    ),
  )
  assert.equal(batch.filter((x) => x.status === 200).length, 3)
  assert.equal(batch.filter((x) => x.status === 429).length, 9)
  assert.equal(mail.size, 3)
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM paper_verification').first()).n, 3)
})
test('A13: unverified targets, malformed rules, oversized UTF-8 and a foreign logout are rejected', async (t) => {
  const { login, api, db } = setup(t)
  const a = await login(61),
    b = await login(62)
  for (const x of [
    target(0),
    { ...target(63), address: [target(63).address] },
    { ...target(63), name: '\u200b' },
    { ...target(63), name: 'line\nname' },
    { ...target(63), name: ' ' },
  ]) {
    assert.equal((await a.send({ action: 'favorite', enabled: true, target: x })).status, 400)
    assert.equal((await a.send({ action: 'follow', target: x, rules, revision: 0 })).status, 400)
  }
  assert.equal((await a.send({ action: 'follow', target: target(63), revision: 0 })).status, 400)
  assert.equal(
    (await a.send({ action: 'favorite', enabled: true, target: target(63), extra: '用'.repeat(1500) }))
      .status,
    400,
  )
  assert.equal((await a.read()).stars.length, 0)
  assert.equal(
    (
      await a.send({
        action: 'favorite',
        enabled: true,
        target: { ...target(63), name: '鲸'.repeat(300) },
      })
    ).status,
    200,
  )
  const logout = await api({ action: 'logout', sessionId: a.sessionId }, b.cookie)
  assert.equal(logout.status, 409)
  assert.equal((await api({ action: 'logout' }, b.cookie)).status, 409)
  assert.equal(logout.cookie, undefined)
  assert.equal((await db.prepare('SELECT count(*) AS n FROM paper_sessions').first()).n, 2)
})
test('A14: quotes expire at the API boundary without mutating the saved account', async (t) => {
  let now = Math.floor(Date.now() / 1000)
  t.mock.method(Date, 'now', () => now * 1000)
  const { a, db } = await withLot(t)
  const portfolio = JSON.parse(
    (await db.prepare('SELECT portfolio FROM paper_accounts').first()).portfolio,
  )
  Object.assign(portfolio.lots[0], { marked: now, liquid: { shares: 20e6, amount: 8e6 } })
  const original = JSON.stringify(portfolio)
  await db.prepare('UPDATE paper_accounts SET portfolio=?').bind(original).all()
  now += 120
  const current = (await a.read()).account
  assert.equal(current.lots[0].bid, 400000)
  assert.equal(current.lots[0].liquid.amount, 8e6)
  now++
  const old = (await a.read()).account
  assert.equal(old.lots[0].bid, null)
  assert.equal(old.lots[0].liquid, undefined)
  assert.equal((await db.prepare('SELECT portfolio FROM paper_accounts').first()).portfolio, original)
})

test('A16: a corrupt balance, duplicate lot or missing plan is never displayed, executed or overwritten', async (t) => {
  let quotes = 0
  const { a, db, close } = await withLot(t, {
    quote: () => {
      quotes++
      return [depth()]
    },
  })
  const row = () => db.prepare('SELECT revision,portfolio,lease,failures FROM paper_accounts').first()
  const good = JSON.parse((await row()).portfolio)
  const amount = good.lots[0].cost
  const examples = [
    { ...good, cash: good.cash + 1 },
    { ...good, cash: 1.2 },
    { ...good, plans: [] },
    { ...good, cash: good.cash - amount, lots: [good.lots[0], good.lots[0]] },
    { ...good, lots: [{ ...good.lots[0], shares: 0 }] },
    { ...good, cash: good.cash + amount * 2, lots: [{ ...good.lots[0], cost: -amount }] },
  ]
  for (const [i, bad] of examples.entries()) {
    const json = JSON.stringify(bad)
    await db.prepare('UPDATE paper_accounts SET portfolio=?,due=1').bind(json).all()
    const page = await a.read()
    assert.match(page.error, /未通过核对/)
    assert.equal(page.account, undefined)
    assert.equal((await close()).status, 503)
    assert.equal(
      (await a.send({ action: 'pause', id: key(good.plans[0].target), revision: 0 })).status,
      503,
    )
    await tick(db)
    assert.deepEqual({ ...(await row()) }, { revision: 0, portfolio: json, lease: 0, failures: i + 1 })
  }
  assert.equal(quotes, 0)
  assert.equal((await db.prepare('SELECT count(*) AS n FROM paper_history').first()).n, 0)
  await db.prepare('UPDATE paper_accounts SET portfolio=?').bind(JSON.stringify(good)).all()
  assert.equal((await close()).status, 200)
  assert.equal(quotes, 1)
})

test('A18: a withdrawal or replacement of a signal between pricing and commit cannot spend or advance the account', async (t) => {
  let now = Math.floor(Date.now() / 1000)
  t.mock.method(Date, 'now', () => now * 1000)
  let books = 0,
    expire = false
  const { db } = setup(t, {
    quote: () => {
      books++
      if (expire) now += 2
      return [depth()]
    },
  })
  for (const [i, change] of ['revoke', 'replace', 'expire'].entries()) {
    const plan = strategy(4201 + i, now - 180)
    plan.signalVersion = 'orders-v1'
    const owner = 'race-' + change
    const json = JSON.stringify(account(plan))
    const key = 'orders/' + plan.target.address
    await db
      .prepare('INSERT INTO paper_accounts(owner,email_tag,created,portfolio,due) VALUES(?,?,?,?,?)')
      .bind(owner, owner, now - 180, json, now)
      .all()
    await publishOrder(db, plan.target.address, change === 'expire' ? now - 119 : now, '1', 5)
    const count = async () =>
      (await db.prepare('SELECT count(*) n FROM paper_history WHERE owner=?').bind(owner).first()).n
    const row = () =>
      db
        .prepare('SELECT portfolio,revision,failures,lease FROM paper_accounts WHERE owner=?')
        .bind(owner)
        .first()
    const before = books
    expire = change === 'expire'
    let changes = 0
    const racing = {
      prepare: db.prepare,
      async batch(statements) {
        // The earlier lease transaction must see the still-valid signal.
        if (books === before) return db.batch(statements)
        changes++
        if (!expire) now += 2
        if (change === 'revoke')
          await db.prepare('UPDATE pnl_publications SET revoked=? WHERE stream=?').bind(now, key).all()
        if (change === 'replace') await publishOrder(db, plan.target.address, now, '1', 7)
        return db.batch(statements)
      },
    }
    await tick(racing)
    expire = false
    assert.equal(changes, 1)
    assert.equal(books, before + 1)
    const failed = await row()
    assert.equal(failed.revision, 0, change)
    assert.equal(failed.portfolio, json)
    assert.equal(failed.lease, 0)
    assert.equal(failed.failures, 1)
    assert.equal(await count(), 0)
    now += 60
    await publishOrder(db, plan.target.address, now, '1', 67)
    await tick(db)
    const saved = await row()
    assert.equal(saved.revision, 1)
    assert.equal(saved.failures, 0)
    assert.equal(JSON.parse(saved.portfolio).cash, 975e6)
    assert.equal(await count(), 1)
    await db.prepare('UPDATE paper_accounts SET due=0 WHERE owner=?').bind(owner).all()
  }
})
