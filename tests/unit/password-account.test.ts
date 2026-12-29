import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Database, Statement } from '@/database/store'
import { accountApi, type AccountEnv } from '@/features/portfolio/account-api'
import { applied, checkMigration } from '../../scripts/release-inputs.mjs'

const site = 'https://paper.example.invalid'
const recipient = 'member@example.invalid'
const other = 'other@example.invalid'
const initial = 'synthetic café password'
const replacement = 'different fixture passphrase'
const secret = () => randomBytes(32).toString('hex')

// Use the same synchronous transaction boundaries as the standalone adapter.
// No built Worker, live database, external transport or actual clock waits.
function fixture(t: TestContext, beforeReceipt?: (code: string) => Promise<void>) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('PRAGMA foreign_keys=ON')
  for (const [i, [name]] of applied.entries()) {
    const file = 'drizzle/' + name + '.sql'
    const bytes = readFileSync(file)
    checkMigration(i, file, bytes)
    db.exec(bytes.toString())
  }
  type Native = Statement & { execute(): { results: unknown[] } }
  function prepare(sql: string, args: (string | number)[] = []): Native {
    const stmt = db.prepare(sql)
    const execute = () => ({ results: stmt.all(...args) })
    return {
      bind: (...values) => prepare(sql, values),
      async first<T>() {
        return (execute().results[0] as T) ?? null
      },
      async all<T>() {
        return { results: execute().results as T[] }
      },
      execute,
    }
  }
  const DB: Database = {
    prepare,
    async batch(statements) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = statements.map((stmt) => (stmt as Native).execute())
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
  let now = Math.floor(Date.now() / 1000)
  t.mock.method(Date, 'now', () => now * 1000)
  const run = randomBytes(8).toString('hex')
  const until = now + 900
  const key = secret(),
    pepper = secret(),
    mailKey = secret()
  const env: AccountEnv = {
    DB,
    ODDSFLOCK_MAIL_SECRET: mailKey,
    ODDSFLOCK_MAIL_URL: 'https://script.google.com/macros/s/fixture/exec',
    ODDSFLOCK_PASSWORD_PEPPER: pepper,
    ODDSFLOCK_TEST_ENROLLMENT: ['v1', run, until, key].join(':'),
  }
  const mailbox = new Map<string, string>()
  const protectedValues = new Set([key, pepper, mailKey, run, recipient, other, initial, replacement])
  const logs: unknown[] = []
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    t.mock.method(console, level, (...args: unknown[]) => logs.push(args))
  const clean = (data: string) => {
    for (const value of protectedValues) assert(!data.includes(value), 'private value in response or log')
  }
  const relay = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, env.ODDSFLOCK_MAIL_URL)
    assert.equal(init.credentials, 'omit')
    const { message, signature } = JSON.parse(String(init.body))
    assert(createHmac('sha256', mailKey).update(message).digest('base64') === signature)
    const mail = JSON.parse(message)
    assert.deepEqual(Object.keys(mail).sort(), ['at', 'code', 'email', 'id', 'purpose'])
    assert([recipient, other].includes(mail.email) && /^\d{6}$/.test(mail.code))
    protectedValues.add(JSON.stringify(mail.code))
    mailbox.set(mail.email, mail.code)
    await beforeReceipt?.(mail.code)
    return Response.json({ ok: true, id: mail.id })
  })
  t.after(() => clean(JSON.stringify(logs)))
  async function request(body?: Record<string, unknown>, cookie = '', peer = 'local') {
    const response = await accountApi(
      new Request(site + '/api/paper/', {
        method: body ? 'POST' : 'GET',
        headers: { origin: site, cookie, 'X-OddsFlock': 'account', 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      }),
      env,
      site,
      peer,
    )
    const header = response.headers.get('set-cookie') ?? ''
    const next = header.split(';')[0]
    if (next && !next.endsWith('=')) protectedValues.add(next.split('=')[1])
    const text = await response.text()
    clean(text)
    assert.match(response.headers.get('cache-control') ?? '', /no-store/)
    if (!response.ok) assert(!header)
    return { status: response.status, data: JSON.parse(text), cookie: next, header }
  }
  async function send(email = recipient) {
    mailbox.delete(email)
    assert.equal((await request({ action: 'send', email })).status, 200)
    const code = mailbox.get(email)
    assert(code)
    return { action: 'verify', email, code }
  }
  async function otp(email = recipient) {
    const input = await send(email)
    const auth = await request(input)
    assert.equal(auth.status, 200)
    assert(auth.cookie)
    const { data } = await request(undefined, auth.cookie)
    assert.equal(data.status, 'active')
    return { cookie: auth.cookie, sessionId: data.sessionId, data, input }
  }
  const login = (email = recipient, password = initial, peer?: string) =>
    request({ action: 'password-login', email, password }, '', peer)
  const set = (session: { cookie: string; sessionId: string }, password = initial) =>
    request({ action: 'password-set', password, sessionId: session.sessionId }, session.cookie)
  const invite = (slot: number, origin = site) => {
    const invitation = createHmac('sha256', Buffer.from(key, 'hex'))
      .update(['oddsflock-test-v1', origin, run, until, slot].join('|'))
      .digest('hex')
    protectedValues.add(invitation)
    return { action: 'test-enroll', slot, invitation, password: initial }
  }
  const count = (table: string) => db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n
  return {
    db,
    env,
    request,
    send,
    otp,
    login,
    set,
    count,
    invite,
    until,
    clean,
    slot: (n: number) => run + '-' + String(n).padStart(3, '0') + '@test.oddsflock.invalid',
    deliveries: () => relay.mock.callCount(),
    time: () => now,
    advance: (seconds: number) => {
      now += seconds
    },
  }
}

test('only a fresh OTP session can set a password once, with a replacement cookie', async (t) => {
  const f = fixture(t)
  const session = await f.otp()
  assert.equal(session.data.passwordSetupUntil, f.time() + 300)
  assert.equal(session.data.hasPassword, false)
  assert.equal((await f.request(session.input)).status, 403)
  assert.equal((await f.set({ ...session, sessionId: 'stale' })).status, 409)
  for (const invalid of [' '.repeat(20), 'a'.repeat(14), 'a'.repeat(129), initial + '\n'])
    assert.equal((await f.set(session, invalid)).status, 400)
  const rotated = await f.set(session)
  assert.equal(rotated.status, 200)
  assert(rotated.cookie && rotated.cookie !== session.cookie)
  assert.match(rotated.header, /; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800$/)
  assert.equal((await f.request(undefined, session.cookie)).data.status, 'anonymous')
  const { data } = await f.request(undefined, rotated.cookie)
  assert.equal(data.hasPassword, true)
  assert.equal(data.passwordSetupUntil, 0)
  assert.equal(f.count('paper_password_grants'), 0)
  assert.equal((await f.set({ ...data, cookie: rotated.cookie }, replacement)).status, 403)
  const login = await f.login('  ' + recipient.toUpperCase() + ' ', initial.normalize('NFD'))
  assert.equal(login.status, 200)
  assert(login.cookie && login.cookie !== rotated.cookie)
  const logged = await f.request(undefined, login.cookie)
  assert.equal(logged.data.email, 'm***@example.invalid')
  assert.equal(logged.data.passwordSetupUntil, 0)
  assert.equal(f.deliveries(), 1)
  assert.equal(f.count('paper_accounts'), 1)
  assert.equal(f.count('paper_passwords'), 1)
  f.clean(JSON.stringify(f.db.prepare('SELECT * FROM paper_passwords').all()))
})

test('OTP reset revokes prior sessions, sibling OTP grants and outstanding codes for only that owner', async (t) => {
  const f = fixture(t)
  const first = await f.set(await f.otp())
  const login = await f.login()
  const unaffected = await f.otp(other)
  f.advance(60)
  const prior = await f.otp()
  f.advance(60)
  const fresh = await f.otp()
  f.advance(60)
  const outstanding = await f.send()
  const changed = await f.set(fresh, replacement)
  assert.equal(changed.status, 200)
  for (const session of [first, login, prior, fresh])
    assert.equal((await f.request(undefined, session.cookie)).data.status, 'anonymous')
  assert.equal((await f.request(outstanding)).status, 403)
  assert.equal((await f.request(undefined, changed.cookie)).data.status, 'active')
  assert.equal((await f.request(undefined, unaffected.cookie)).data.status, 'active')
  assert.equal(f.count('paper_sessions'), 2)
  assert.equal(f.count('paper_password_grants'), 1)
  const wrong = await f.login()
  assert.equal(wrong.status, 403)
  assert.deepEqual(await f.login('unknown@example.invalid'), wrong)
  assert.deepEqual(await f.login(other), wrong)
  assert.equal((await f.login(recipient, replacement)).status, 200)
  assert.equal(f.count('paper_accounts'), 2)
})

test('a late email receipt cannot activate or confirm an OTP cleared by password reset', async (t) => {
  const arrived = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  let hold = false
  const f = fixture(t, async (code) => {
    if (!hold) return
    arrived.resolve(code)
    await release.promise
  })
  assert.equal((await f.set(await f.otp())).status, 200)
  f.advance(60)
  const fresh = await f.otp()
  f.advance(60)
  hold = true
  const pending = f.request({ action: 'send', email: recipient })
  const code = await Promise.race([
    arrived.promise,
    pending.then(() => assert.fail('delivery was not held')),
  ])
  try {
    assert.equal((await f.set(fresh, replacement)).status, 200)
  } finally {
    release.resolve()
  }
  const late = await pending
  assert.equal(late.status, 409)
  assert.equal(late.data.sent, undefined)
  assert.equal(f.db.prepare('SELECT expires FROM paper_verification').get()?.expires, 0)
  assert.equal((await f.request({ action: 'verify', email: recipient, code })).status, 403)
  assert.equal((await f.login(recipient, replacement)).status, 200)
  assert.equal(f.deliveries(), 3)
})

test('OTP, password grant and session expire independently at their exact server deadlines', async (t) => {
  const f = fixture(t)
  const late = await f.send()
  f.advance(600)
  assert.equal((await f.request(late)).status, 403)
  assert.equal(f.count('paper_accounts'), 0)
  const session = await f.otp()
  f.advance(300)
  assert.equal((await f.set(session)).status, 403)
  assert.equal(f.count('paper_passwords'), 0)
  const { data } = await f.request(undefined, session.cookie)
  assert.equal(data.status, 'active')
  assert.equal(data.passwordSetupUntil, 0)
  const grant = await f.otp()
  const attempts = await Promise.all([f.set(grant), f.set(grant)])
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 403])
  assert.equal(f.count('paper_sessions'), 1)
  const login = await f.login()
  assert.equal(login.status, 200)
  f.advance(7 * 86400)
  assert.equal((await f.request(undefined, login.cookie)).data.status, 'anonymous')
})

test('password limits apply by normalized identity and by peer, with separate cooldowns', async (t) => {
  const f = fixture(t)
  assert.equal((await f.set(await f.otp())).status, 200)
  for (let i = 0; i < 8; i++) assert.equal((await f.login(recipient, replacement)).status, 403)
  assert.equal((await f.login(recipient.toUpperCase(), initial, 'another')).status, 429)
  f.advance(599)
  assert.equal((await f.login()).status, 429)
  f.advance(1)
  assert.equal((await f.login()).status, 200)
  // Badly formed passwords consume a peer attempt but no per-user allowance.
  for (let i = 0; i < 30; i++) assert.equal((await f.login(other, '', 'busy')).status, 403)
  assert.equal((await f.login(recipient, initial, 'busy')).status, 429)
  assert.equal((await f.login()).status, 200)
  f.advance(60)
  assert.equal((await f.login(recipient, initial, 'busy')).status, 200)
  assert.equal(f.deliveries(), 1)
})

test('password changes require fresh grants even when throttled', async (t) => {
  const f = fixture(t)
  for (let i = 0; i < 5; i++) {
    assert.equal((await f.set(await f.otp())).status, 200)
    f.advance(60)
  }
  const session = await f.otp()
  assert.equal((await f.set(session, replacement)).status, 429)
  f.advance(300)
  assert.equal((await f.set(session, replacement)).status, 403)
  assert.equal((await f.set(await f.otp(), replacement)).status, 200)
})

test('without password configuration the original email flow remains available and creates no grant', async (t) => {
  const f = fixture(t)
  delete f.env.ODDSFLOCK_PASSWORD_PEPPER
  const session = await f.otp()
  assert.equal(session.data.passwordEnabled, undefined)
  assert.equal(f.count('paper_password_grants'), 0)
  assert.equal((await f.set(session)).status, 503)
  assert.equal((await f.login()).status, 503)
  assert.equal((await f.request(f.invite(1))).status, 403)
})

test('a site-bound invitation only enrolls its dedicated slot, without issuing a session or sending mail', async (t) => {
  const f = fixture(t)
  const invite = f.invite(100)
  for (const invalid of [
    f.invite(0),
    f.invite(101),
    f.invite(100, 'https://elsewhere.example.invalid'),
    { ...invite, slot: 1 },
    { ...invite, slot: '100' },
    { ...invite, invitation: secret() },
  ])
    assert.equal((await f.request(invalid)).status, 403)
  assert.equal((await f.request({ ...invite, password: 'short' })).status, 400)
  assert.equal(f.count('paper_accounts'), 0)
  const results = await Promise.all([f.request(invite), f.request(invite)])
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409])
  const enrolled = results.find((r) => r.status === 201)!
  assert.deepEqual(enrolled.data, { enrolled: true, slot: 100, expires: f.until })
  assert(!enrolled.cookie)
  assert.equal((await f.request({ ...invite, password: replacement })).status, 409)
  for (const table of ['paper_accounts', 'paper_test_accounts', 'paper_passwords'])
    assert.equal(f.count(table), 1)
  assert.equal(f.count('paper_sessions'), 0)
  const email = f.slot(100)
  for (const action of ['send', 'verify'])
    assert.equal((await f.request({ action, email: email.toUpperCase(), code: '000000' })).status, 400)
  assert.equal(f.count('paper_verification'), 0)
  assert.equal(f.deliveries(), 0)
  assert.equal((await f.login(email, replacement)).status, 403)
  const login = await f.login(email)
  assert.equal(login.status, 200)
  assert.match(login.header, /Max-Age=900$/)
  const { data } = await f.request(undefined, login.cookie)
  assert.equal(data.email, '测试账户 100')
  assert.equal(data.managedTest, true)
  assert.equal(data.expires, f.until)
  assert.equal(data.hasPassword, true)
  assert.equal(data.passwordSetupUntil, 0)
  assert.equal(data.account.capital, 0)
  assert.deepEqual(data.account.plans, [])
  assert.equal((await f.set({ ...data, cookie: login.cookie })).status, 403)
  assert.equal((await f.request(f.invite(1), login.cookie)).status, 409)
  const events = f.db.prepare('SELECT kind,payload FROM paper_test_events ORDER BY id').all()
  f.clean(JSON.stringify(events))
  assert.deepEqual(
    events.map((r) => r.kind),
    ['ENROLLED', 'PASSWORD_LOGIN'],
  )
  assert(events.every((r) => r.payload === '{}'))
  f.advance(900)
  assert.equal((await f.request(undefined, login.cookie)).data.status, 'anonymous')
  assert.equal((await f.login(email)).status, 403)
  assert.equal((await f.request(f.invite(1))).status, 403)
  assert.equal(f.count('paper_test_events'), 2)
  assert.equal(f.deliveries(), 0)
})

test('the test enrollment transaction leaves no partial principal after a failed audit write', async (t) => {
  const f = fixture(t)
  f.db.exec(
    "CREATE TRIGGER reject_event BEFORE INSERT ON paper_test_events BEGIN SELECT RAISE(ABORT,'fixture'); END",
  )
  const invite = f.invite(1)
  assert.equal((await f.request(invite)).status, 503)
  for (const table of ['paper_accounts', 'paper_passwords', 'paper_test_accounts', 'paper_test_events'])
    assert.equal(f.count(table), 0)
  f.db.exec('DROP TRIGGER reject_event')
  assert.equal((await f.request(invite)).status, 201)
  const login = await f.login(f.slot(1))
  assert.equal(login.status, 200)
  delete f.env.ODDSFLOCK_PASSWORD_PEPPER
  assert.equal((await f.request(undefined, login.cookie)).data.status, 'anonymous')
  assert.equal(f.deliveries(), 0)
})
