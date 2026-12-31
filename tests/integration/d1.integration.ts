/**
 * Optional, local-only release check. Use Node >=22.19 with an existing
 * `npm run build:worker` output. Install the emulator outside the project:
 *
 *   PX_D1_TOOLS="$(mktemp -d)"
 *   npm install --prefix "$PX_D1_TOOLS" --no-save --ignore-scripts --no-audit --no-fund miniflare@5.20261217.1
 *   PX_D1_TOOLS="$PX_D1_TOOLS" node --import tsx tests/integration/d1.integration.ts
 *
 * The test itself needs no network, deployment credentials or persistent D1.
 * Only the compiled origin literal changes in memory for the loopback Host.
 */
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import type { Database } from '@/database/store'
import type { Account, RecordLine } from '@/features/copy-trading/engine'
import type { ScanTrace } from '@/features/copy-trading/execution'
import { publishOrder } from '../unit/reconciliation-orders'
import { syntheticFrame } from '../unit/reconciliation-boards'
import { publish, revoke } from '@/features/reconciliation/publications'
import { validRankings } from '@/features/reconciliation/ranking'
import { referenceCopy, seedAccount } from './d1-restore'

export async function localWorkerSource(origin: string) {
  assert(new URL(origin).hostname === '127.0.0.1')
  const source = await readFile('dist/server/index.js', 'utf8')
  const pins = source.match(/WALLET_ORIGIN:"https:\/\/[^"]+"/g)
  assert(pins?.length === 1, 'Expected one fixed HTTPS origin in the compiled Worker')
  return source.replace(pins[0], 'WALLET_ORIGIN:' + JSON.stringify(origin))
}
const host = '127.0.0.1'
const port = 3528
const origin = `https://${host}:${port}`

// Keep the optional emulator out of the application's dependency graph.
type Runtime = {
  dispatchFetch(url: string, init?: RequestInit): Promise<Response>
  getD1Database(name: string): Promise<Database>
  dispose(): Promise<void>
}
async function startWorker(
  localOrigin = origin,
  outboundService: (request: Request) => Response | Promise<Response> = () =>
    new Response(null, { status: 403 }),
  mail = false,
  passwords?: { ODDSFLOCK_PASSWORD_PEPPER: string; ODDSFLOCK_TEST_ENROLLMENT: string },
) {
  const dir = process.env.PX_D1_TOOLS
  assert(dir, 'Set PX_D1_TOOLS to the temporary directory documented above')
  const load = createRequire(resolve(dir, 'package.json'))
  const pkg = resolve(dir, 'node_modules/miniflare')
  assert.equal(load(pkg + '/package.json').version, '5.20261217.1')
  const { Miniflare, convertV4MiniflareOptions } = load(pkg) as {
    Miniflare: new (options: unknown) => Runtime
    convertV4MiniflareOptions(options: object): object
  }
  const script = await localWorkerSource(localOrigin)
  return new Miniflare(
    convertV4MiniflareOptions({
      script,
      modules: true,
      host,
      port,
      cf: {},
      compatibilityDate: '2026-01-01',
      d1Databases: ['DB'],
      bindings: {
        ...passwords,
        ...(mail
          ? {
              ODDSFLOCK_MAIL_SECRET: 'a'.repeat(64),
              ODDSFLOCK_MAIL_URL: 'https://script.google.com/macros/s/test-deployment/exec',
            }
          : {}),
      },
      outboundService,
    }),
  )
}

async function migrate(db: Database) {
  const packaged = async (name: string) => {
    const file = 'drizzle/' + name
    const content = await readFile('dist/' + file, 'utf8')
    assert(content === (await readFile(file, 'utf8')), 'Stale release migration: ' + name)
    return content
  }
  const journal: { dialect: string; entries: { idx: number; tag: string }[] } = JSON.parse(
    await packaged('meta/_journal.json'),
  )
  assert.equal(journal.dialect, 'sqlite')
  assert.equal(journal.entries[0]?.tag, '0000_wallet')
  assert.equal(journal.entries[2]?.tag, '0002_agent_forecasts')
  for (const [index, { idx, tag }] of journal.entries.entries()) {
    assert.equal(idx, index)
    assert.match(tag, /^\d{4}_[\w-]+$/)
    const statements = (await packaged(tag + '.sql')).split('--> statement-breakpoint')
    await db.batch(statements.map((sql) => db.prepare(sql.trim())))
  }
  const count = await db
    .prepare('SELECT COUNT(*) AS n FROM wallet_saved_contracts')
    .first<{ n: number }>()
  assert.equal(count?.n, 0)
}

test('public discovery works inside workerd, keeps credentials local and refuses redirects', async (t) => {
  const hosts: string[] = []
  const mf = await startWorker(origin, (req) => {
    const url = new URL(req.url)
    hosts.push(url.hostname)
    if (req.headers.has('authorization') || req.headers.has('cookie')) throw Error('credential forwarded')
    if (url.hostname === 'predict.olas.network')
      return Response.json({
        agentType: 'polystrat',
        rankBy: 'pnl',
        window: '30d',
        totalRanked: 0,
        updatedAt: new Date().toISOString(),
        agents: [],
      })
    if (url.searchParams.get('time_period') === 'day')
      return Response.redirect('https://forbidden.invalid/')
    if (url.pathname === '/v2/activity') {
      assert.equal(url.searchParams.get('side'), 'BUY')
      return Response.json({ data: [], pagination: { next_cursor: null, has_more: false } })
    }
    if (url.pathname === '/v2/positions') {
      assert(['OPEN', 'CLOSED'].includes(url.searchParams.get('status')!))
      return Response.json({ data: [], pagination: { next_cursor: null } })
    }
    return Response.json({
      data: [{ rank: 1, user_id: '0x' + '2'.repeat(40), user_name: 'Example', pnl: 10 }],
    })
  })
  t.after(() => mf.dispose())
  const read = (source: string, period: string) =>
    mf.dispatchFetch(origin + '/api/v4/discover/?action=board&source=' + source + '&window=' + period, {
      headers: { 'X-OddsFlock': 'discover', cookie: 'unrelated=1' },
    })
  const db = await mf.getD1Database('DB')
  await migrate(db)
  const current = Math.floor(Date.now() / 1000)
  const verified = syntheticFrame('month', current - 5)
  await publish(db, verified, validRankings, current)
  const check = await mf.dispatchFetch(origin + '/api/v4/discover/?action=verification', {
    headers: { 'X-OddsFlock': 'discover' },
  })
  const projections = (await check.json()) as { status: string; frame?: typeof verified }[]
  assert.equal(projections[2].status, 'VERIFIED')
  assert.deepEqual(projections[2].frame, verified)
  assert.equal(projections[0].status, 'PENDING')
  assert.deepEqual(hosts, [])
  async function ready(source: string, period: string) {
    for (let i = 0; i < 120; i++) {
      const r = await read(source, period)
      if (r.status !== 202) return r
      await new Promise((r) => setTimeout(r, 30))
    }
    throw Error('expected cache completion')
  }
  const first = await Promise.all(Array.from({ length: 6 }, () => read('wallet', 'week')))
  assert(first.every((r) => [200, 202].includes(r.status)))
  const week = await ready('wallet', 'week')
  assert.equal(week.status, 200)
  const published = (await week.json()) as {
    snapshot: string
    formula: string
    excluded: Record<string, number>
  }
  assert.equal(published.formula, 'buys-v1')
  assert.deepEqual(published.excluded, { 期内无买入: 1 })
  assert.match(published.snapshot, /^[a-f0-9]{64}$/)
  const archived = await mf.dispatchFetch(
    origin + '/api/v4/discover/?action=board&source=wallet&window=week&snapshot=' + published.snapshot,
    {
      headers: { 'X-OddsFlock': 'discover' },
    },
  )
  assert.equal(archived.status, 200)
  assert.equal(archived.headers.get('X-Cache-Status'), 'archived')
  assert.deepEqual(await archived.json(), { ...published, stale: true })
  assert.equal(hosts.length, 2) // No BUYs, no need for PnL or positions.
  assert.equal((await ready('agent', '30d')).status, 200)
  assert.equal((await ready('wallet', 'day')).status, 503)
  assert.equal(hosts.length, 4)
  assert.equal((await read('wallet', 'day')).status, 503)
  assert.equal((await read('wallet', 'week')).headers.get('X-Cache-Status'), 'fresh')
  assert.equal(hosts.length, 4)
  await db.prepare("UPDATE discovery_cache SET retry_at=0 WHERE cache_key='board:wallet:week'").all()
  const stale = await read('wallet', 'week')
  assert.equal(stale.status, 200)
  assert.equal(stale.headers.get('X-Cache-Status'), 'refreshing')
  assert.equal(((await stale.json()) as { stale: boolean }).stale, true)
  const stats = await mf.dispatchFetch(
    origin + '/api/v4/discover/?action=stats&source=wallet&window=week&address=0x' + '2'.repeat(40),
    { headers: { 'X-OddsFlock': 'discover' } },
  )
  assert.equal(stats.status, 200)
  const profit = (await stats.json()) as { pnl: number; roi: number | null; cost: number | null }
  assert.equal(profit.pnl, 10)
  assert.equal(profit.roi, null)
  assert.equal(profit.cost, null)
  const outside = await mf.dispatchFetch(
    origin + '/api/v4/discover/?action=stats&source=wallet&window=week&address=0x' + '3'.repeat(40),
    { headers: { 'X-OddsFlock': 'discover' } },
  )
  assert.equal(outside.status, 400)
  // The same-hour retry reuses the verified public list and the empty BUY page.
  assert.deepEqual(hosts, [
    'data-api.polymarket.com',
    'data-api.polymarket.com',
    'predict.olas.network',
    'data-api.polymarket.com',
  ])
})

test('cloud registration, account isolation, atomic strategies and scheduled simulation without a browser', async (t) => {
  let otp = '',
    sent = 0
  const user = '0x' + '2'.repeat(40)
  const mf = await startWorker(
    origin,
    async (req) => {
      const url = new URL(req.url)
      assert.equal(req.headers.has('authorization'), false)
      if (url.host === 'script.google.com') {
        assert.equal(req.method, 'POST')
        const { message, signature } = (await req.json()) as { message: string; signature: string }
        assert.equal(signature, createHmac('sha256', 'a'.repeat(64)).update(message).digest('base64'))
        const body = JSON.parse(message)
        assert.equal(body.email, 'a@example.invalid')
        otp = body.code
        sent++
        return Response.redirect('https://script.googleusercontent.com/macros/echo?id=' + body.id, 302)
      }
      if (url.host === 'script.googleusercontent.com') {
        assert.equal(req.method, 'GET')
        assert.equal(req.body, null)
        return Response.json({ ok: true, id: url.searchParams.get('id') })
      }
      if (url.pathname === '/v2/activity')
        return Response.json({
          data: [
            {
              type: 'TRADE',
              proxy_wallet: user,
              condition_id: '0x' + 'a'.repeat(64),
              token_id: '12',
              timestamp: Math.floor(Date.now() / 1000) - 1,
              side: 'BUY',
              price: 0.1,
              size: 100,
              transaction_hash: '0x' + 'e'.repeat(64),
              title: 'Forecast',
              outcome: 'Yes',
            },
          ],
          pagination: { next_cursor: null },
        })
      if (url.hostname === 'gamma-api.polymarket.com') return Response.json([])
      if (url.hostname === 'clob.polymarket.com')
        return Response.json([
          {
            asset_id: '12',
            timestamp: String(Date.now()),
            bids: [{ size: '500', price: '0.4' }],
            asks: [{ size: '500', price: '0.5' }],
          },
        ])
      return new Response(null, { status: 400 })
    },
    true,
  )
  t.after(() => mf.dispose())
  const db = await mf.getD1Database('DB')
  await migrate(db)
  let cookie = '',
    sessionId = ''
  async function api(body?: object, who = 'a', from = origin) {
    const r = await mf.dispatchFetch(origin + '/api/paper/', {
      method: body ? 'POST' : 'GET',
      headers: {
        'X-OddsFlock': 'account',
        'content-type': 'application/json',
        origin: from,
        'oai-authenticated-user-id': 'ignore-this',
        'oai-authenticated-user-email': 'ignored@example.invalid',
        cookie: who === 'a' ? cookie : '',
      },
      body: body ? JSON.stringify({ email: ' A@Example.Invalid ', sessionId, ...body }) : undefined,
    })
    return {
      cookie: r.headers.get('set-cookie'),
      status: r.status,
      data: (await r.json()) as {
        status: string
        sessionId: string
        revision: number
        stars: unknown[]
        account: { capital: number; cash: number; plans: unknown[]; lots: { shares: number }[] }
        history: unknown[]
      },
    }
  }
  assert.equal((await api(undefined, '')).data.status, 'anonymous')
  assert.equal((await api({ action: 'send' }, 'a', 'https://bad.invalid')).status, 403)
  assert.equal((await api({ action: 'send', email: 'a@b.com,other@x.com' })).status, 400)
  assert.equal((await api({ action: 'send' })).status, 200)
  assert.equal((await api({ action: 'send' })).status, 429)
  assert.equal(sent, 1)
  assert.equal(
    (await api({ action: 'verify', code: otp === '000000' ? '111111' : '000000' })).status,
    403,
  )
  assert.equal((await api({ action: 'verify', email: 'other@example.invalid', code: otp })).status, 403)
  const attempts = await Promise.all([
    api({ action: 'verify', code: otp }),
    api({ action: 'verify', code: otp }),
  ])
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 403])
  const login = attempts.find((a) => a.status === 200)!
  assert.match(login.cookie!, /^__Host-oddsflock=[a-f0-9]{64}; Path=\/; HttpOnly; Secure; SameSite=Lax/)
  cookie = login.cookie!.split(';')[0]
  const profile = (await api()).data
  assert.equal(profile.status, 'active')
  sessionId = profile.sessionId
  assert.equal((await api({ action: 'verify', code: otp }, 'b')).status, 403)
  const target = { name: 'Alice', source: 'wallet', address: user }
  const favorite = await api({ action: 'favorite', enabled: true, target })
  assert.equal(favorite.data.stars.length, 1)
  assert.equal((await api(undefined, 'b')).data.status, 'anonymous')
  assert.equal((await api({ action: 'favorite', enabled: false, target }, 'b')).status, 401)
  const rules = {
    mode: 'fixed',
    value: 25,
    cap: 25,
    capital: 1000,
    sync: true,
    take: 0,
    stop: 0,
    limit: 100,
  }
  const follow = { action: 'follow', target, rules, revision: 0 }
  const results = await Promise.all([api(follow), api(follow)])
  assert.equal(results.filter((x) => x.status === 200).length, 1)
  assert.equal((await api()).data.account.cash, 1000000000)
  // Simulate the passage of time without leaving a browser or account page open.
  const stored = await db.prepare('SELECT portfolio FROM paper_accounts').first<{ portfolio: string }>()
  const state = JSON.parse(stored!.portfolio)
  assert.equal(state.plans[0].signalVersion, 'orders-v1')
  await publishOrder(db, user, Math.floor(Date.now() / 1000), '12')
  state.plans[0].since -= 10
  state.plans[0].checked -= 10
  await db.prepare('UPDATE paper_accounts SET due=1,portfolio=?').bind(JSON.stringify(state)).all()
  const wake = () => mf.dispatchFetch(origin + '/api/paper-clock/')
  await Promise.all([wake(), wake()])
  for (let i = 0; i < 80; i++) {
    const row = await db.prepare('SELECT revision FROM paper_accounts').first<{ revision: number }>()
    if (row?.revision === 2) break
    await new Promise((r) => setTimeout(r, 30))
  }
  const filled = (await api()).data
  assert.equal(filled.account.cash, 975000000)
  assert.equal(filled.account.lots[0].shares, 50000000)
  assert.equal(filled.history.length, 1)
  const second = await api({
    ...follow,
    revision: 2,
    target: { ...target, address: '0x' + '3'.repeat(40) },
  })
  assert.equal(second.data.account.plans.length, 2)
  assert.equal(second.data.account.capital, 1000000000)
  assert.equal(second.data.account.cash, 975000000)
  const close = { action: 'close', id: 'wallet-' + user, asset: '12', revision: 3 }
  assert.equal((await api(close)).status, 409)
  assert.equal((await api({ ...close, maxShares: 25e6 })).status, 409)
  assert.equal((await api()).data.account.lots[0].shares, 50e6)
  Object.assign(close, { maxShares: 50e6 })
  assert.equal((await api(close)).data.account.cash, 995000000)
  assert.equal((await api(close)).status, 409)
  assert.equal((await api()).data.history.length, 2)
  const logout = await api({ action: 'logout' })
  assert.match(logout.cookie!, /Max-Age=0/)
  assert.equal((await api()).data.status, 'anonymous')
  assert.equal((await api({ action: 'send' })).status, 429)
  await db.prepare('UPDATE paper_verification SET sent=1').all()
  assert.equal((await api({ action: 'send' })).status, 200)
  const again = await api({ action: 'verify', code: otp })
  assert.equal(again.status, 200)
  assert.notEqual(again.cookie!.split(';')[0], cookie)
  cookie = again.cookie!.split(';')[0]
  assert.equal((await api()).data.stars.length, 1)
  assert.equal((await api()).data.history.length, 2)
  assert.equal((await api({ action: 'favorite', enabled: false, target })).status, 409)
  await db.prepare('UPDATE paper_sessions SET expires=1').all()
  assert.equal((await api()).data.status, 'anonymous')
})

test('workerd enrolls a password-only test slot and commits both paper feeds, receipts and stop in D1', async (t) => {
  const run = randomBytes(8).toString('hex'),
    key = randomBytes(32),
    pepper = randomBytes(32).toString('hex')
  const expires = Math.floor(Date.now() / 1000) + 3600,
    slot = 100
  const email = run + '-100@test.oddsflock.invalid',
    password = randomBytes(24).toString('hex')
  const invitation = createHmac('sha256', key)
    .update(['oddsflock-test-v1', origin, run, expires, slot].join('|'))
    .digest('hex')
  const verified = '0x' + '3'.repeat(40)
  let activity = '0x' + '4'.repeat(40)
  const requests: string[] = []
  let at = 0
  const mf = await startWorker(
    origin,
    async (req) => {
      const url = new URL(req.url)
      requests.push(url.host + url.pathname)
      assert(!req.headers.has('authorization') && !req.headers.has('cookie'))
      if (url.origin === 'https://data-api.polymarket.com' && url.pathname === '/v2/activity') {
        assert.equal(url.searchParams.get('user'), activity)
        assert.equal(url.searchParams.get('type'), 'TRADE')
        return Response.json({
          data: [
            {
              type: 'TRADE',
              proxy_wallet: activity,
              condition_id: '0x' + '5'.repeat(64),
              transaction_hash: '0x' + '6'.repeat(64),
              token_id: '13',
              timestamp: at - 2,
              side: 'BUY',
              size: 100,
              price: 0.1,
              usdc_size: 10,
              title: 'Example',
              outcome: 'Yes',
            },
          ],
          pagination: { next_cursor: null, has_more: false },
        })
      }
      if (url.href === 'https://clob.polymarket.com/books' && req.method === 'POST') {
        const query = (await req.json()) as { token_id: string }[]
        assert.deepEqual(query.map((r) => r.token_id).sort(), ['12', '13'])
        return Response.json(
          query.map(({ token_id }) => ({
            asset_id: token_id,
            timestamp: String(Date.now()),
            bids: [{ size: '500', price: '0.4' }],
            asks: [{ size: '500', price: '0.5' }],
          })),
        )
      }
      return new Response(null, { status: 403 })
    },
    true,
    {
      ODDSFLOCK_PASSWORD_PEPPER: pepper,
      ODDSFLOCK_TEST_ENROLLMENT: ['v1', run, expires, key.toString('hex')].join(':'),
    },
  )
  t.after(() => mf.dispose())
  const db = await mf.getD1Database('DB')
  await migrate(db)
  let cookie = '',
    sessionId = ''
  async function api(input?: object, status = 200) {
    const response = await mf.dispatchFetch(origin + '/api/paper/', {
      method: input ? 'POST' : 'GET',
      headers: { origin, cookie, 'X-OddsFlock': 'account', 'Content-Type': 'application/json' },
      body: input ? JSON.stringify({ sessionId, ...input }) : undefined,
    })
    assert.equal(response.status, status)
    assert.match(response.headers.get('cache-control') ?? '', /no-store/)
    const text = await response.text()
    for (const secret of [email, password, invitation, pepper, key.toString('hex')])
      assert(!text.includes(secret), 'credential returned by paper API')
    return { data: JSON.parse(text), token: response.headers.get('set-cookie')?.split(';')[0] }
  }
  const log = { action: 'test-log' }
  const enroll = { action: 'test-enroll', slot, invitation, password }
  await api(log, 401)
  await api({ action: 'send', email }, 400)
  await api({ ...enroll, slot: 99 }, 403)
  const enrolled = await api(enroll, 201)
  assert.equal(enrolled.token, undefined)
  assert.deepEqual(enrolled.data, { enrolled: true, slot, expires })
  await api(enroll, 409)
  const verifier = await db
    .prepare(
      'SELECT p.iterations,t.slot,t.expires FROM paper_passwords p JOIN paper_test_accounts t ON p.owner=t.owner',
    )
    .all()
  assert.deepEqual(verifier.results, [{ iterations: 100000, slot, expires }])
  const auth = { action: 'password-login', email, password }
  await api({ ...auth, password: password + 'x' }, 403)
  const login = await api(auth)
  assert(login.token && /^__Host-oddsflock=[a-f0-9]{64}$/.test(login.token))
  cookie = login.token
  const profile = (await api()).data
  assert(profile.managedTest && profile.hasPassword)
  assert.equal(profile.expires, expires)
  sessionId = profile.sessionId
  await api({ ...log, sessionId: 'wrong' }, 409)
  await api({ action: 'password-set', password }, 403)
  const rules = {
    mode: 'fixed',
    value: 25,
    cap: 25,
    capital: 1000,
    sync: true,
    take: 0,
    stop: 0,
    limit: 100,
  }
  const follow = (address: string, feed: string, revision: number) => ({
    action: 'follow',
    target: { source: 'wallet', name: 'Example', address },
    rules,
    feed,
    revision,
  })
  await api(follow(verified, 'orders-v1', 0))
  await api(follow(activity, 'public-activity-v1', 0), 409)
  await api(follow(activity, 'orders-v1', 1), 400)
  await api(follow(activity, 'public-activity-v1', 1))
  const saved = await db.prepare('SELECT portfolio FROM paper_accounts').first<{ portfolio: string }>()
  const account = JSON.parse(saved!.portfolio) as Account
  assert.equal(account.plans[0].signalVersion, 'orders-v1')
  assert.equal(account.plans[1].activityVersion, 'public-activity-v1')
  assert.deepEqual(requests, [])
  // Advance only this synthetic clock fixture. All transactions, leases and
  // fills below are produced by the compiled Worker and the local D1 binding.
  at = Math.floor(Date.now() / 1000)
  await publishOrder(db, verified, at, '12')
  for (const p of account.plans) p.since = p.checked = at - 10
  await db.prepare('UPDATE paper_accounts SET due=1,portfolio=?').bind(JSON.stringify(account)).all()
  const wake = async () => {
    const r = await mf.dispatchFetch(origin + '/api/paper-clock/', {
      headers: { 'X-OddsFlock-Pulse': 'client-input' },
    })
    assert.equal(r.status, 204)
    assert.match(r.headers.get('Cache-Control') ?? '', /no-store/)
    assert.equal(await r.text(), '')
    const pulseId = r.headers.get('X-OddsFlock-Pulse')
    assert.match(pulseId ?? '', /^[0-9a-f-]{36}$/)
    return pulseId
  }
  const pulseId = await wake()
  const report = (await api(log)).data
  assert.deepEqual(
    report.events.map((e: { kind: string }) => e.kind),
    ['ENROLLED', 'PASSWORD_LOGIN', 'FOLLOW', 'FOLLOW', 'CLAIMED', 'SCANNED'],
  )
  const scan = report.events.at(-1).payload
  assert.equal(scan.claim.wake, 'paper-clock')
  assert.equal(scan.claim.pulseId, pulseId)
  assert.equal(scan.cadenceSeconds, 20)
  assert.equal(scan.reads.activity.requests, 1)
  assert.equal(scan.claim.batch, 1)
  assert.equal(scan.claim.pool, 5)
  assert.equal(Object.hasOwn(scan.claim, 'recoveredLease'), false)
  assert(scan.claim.wokenAt <= scan.claim.claimed)
  assert.deepEqual(scan.claim, report.events.at(-2).payload)
  const traces = scan.traces as ScanTrace[]
  assert.deepEqual(
    traces.map((r) => r.feed),
    ['orders-v1', 'wallet-activity'],
  )
  assert.equal(traces[0].orderStatus, 'VERIFIED')
  assert(traces.every((r) => r.status === 'SCANNED' && r.newRows === 1 && r.followFills === 1))
  assert.equal(scan.revision, 3)
  assert.equal(report.progress.revision, 3)
  assert.equal(report.progress.lease, 0)
  assert.equal(report.progress.failures, 0)
  assert.equal(report.progress.cash, 950e6)
  assert.equal(report.progress.cost, 50e6)
  assert.equal(report.progress.positions, 2)
  assert.equal(report.history.length, 1)
  const records = report.history[0].entries as RecordLine[]
  assert.deepEqual(records.map((r) => r.asset).sort(), ['12', '13'])
  assert(records.every((r) => r.price === 500000 && r.shares === 50e6 && r.amount === 25e6))
  assert.deepEqual(requests, ['data-api.polymarket.com/v2/activity', 'clob.polymarket.com/books'])
  await api({ action: 'test-stop' })
  await api({ action: 'test-stop' })
  await wake()
  const stopped = (
    await api({ ...log, after: report.events.at(-1).id, historyAfter: report.history[0].id })
  ).data
  assert.equal(stopped.progress.stopped, true)
  assert.equal(stopped.progress.due, 0)
  assert.equal(stopped.progress.revision, 4)
  assert.deepEqual(stopped.history, [])
  assert.deepEqual(
    stopped.events.map((e: { kind: string }) => e.kind),
    ['STOPPED'],
  )
  assert.equal(requests.length, 2)
  assert.equal(await db.prepare('SELECT 1 FROM paper_password_grants').first(), null)
  assert.equal(await db.prepare('SELECT 1 FROM paper_verification').first(), null)

  await t.test(
    'one anonymous Worker request covers a 100-owner D1 fixture, sharing reads and keeping separate histories',
    async () => {
      // This isolated integration test exercises real Worker/SQL limits. The
      // public acceptance run never seeds state or injects an external event.
      const sequence = 'WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<100) '
      // Different from the preceding slot so even a same-second wake
      // exercises a new upstream read, not the source's own HTTP cache.
      activity = '0x' + '8'.repeat(40)
      const portfolio = structuredClone(account)
      portfolio.plans[1].target.address = activity
      const synthetic = 'fedcba9876543210'
      await db.batch([
        db
          .prepare(
            sequence +
              `INSERT INTO paper_accounts(owner,email_tag,created,portfolio,due,revision,lease)
        SELECT 'test:bulk-'||i,'bulk-'||i,?,?,1,2,CASE WHEN i%2=1 THEN ?-i ELSE 0 END FROM seq`,
          )
          .bind(at, JSON.stringify(portfolio), at),
        db
          .prepare(
            sequence +
              `INSERT INTO paper_test_accounts(owner,run,slot,created,expires)
        SELECT 'test:bulk-'||i,?,i,?,? FROM seq`,
          )
          .bind(synthetic, at, expires),
      ])
      requests.length = 0
      // Each expired lease above is unique. A multi-owner claim sets the
      // same deadline for all five owners, forcing the second D1 statement
      // to fail after the first has written its CLAIMED receipts.
      await db.prepare('CREATE UNIQUE INDEX reject_batch ON paper_accounts(lease) WHERE lease>0').all()
      const failed = await mf.dispatchFetch(origin + '/api/paper-clock/')
      assert.equal(failed.status, 503)
      assert.equal(failed.headers.get('X-OddsFlock-Pulse'), null)
      assert.equal(await failed.text(), '')
      assert.deepEqual(requests, [])
      assert.deepEqual(
        await db
          .prepare(
            `SELECT count(*) AS intact, count(e.id) AS events, count(h.id) AS histories
        FROM paper_accounts a JOIN paper_test_accounts t USING(owner)
        LEFT JOIN paper_test_events e USING(owner) LEFT JOIN paper_history h USING(owner)
        WHERE t.run=? AND a.revision=2 AND a.due=1 AND a.failures=0
          AND a.lease=CASE WHEN t.slot%2=1 THEN ?-t.slot ELSE 0 END`,
          )
          .bind(synthetic, at)
          .first(),
        { intact: 100, events: 0, histories: 0 },
      )
      await db.prepare('DROP INDEX reject_batch').all()
      const id = await wake()
      const receipts = await db
        .prepare(
          `SELECT t.slot, c.payload, json_extract(s.payload,'$.claim') AS carried
        FROM paper_test_accounts t JOIN paper_test_events c USING(owner)
        JOIN paper_test_events s USING(owner)
        WHERE t.run=? AND c.kind='CLAIMED' AND s.kind='SCANNED' AND c.id<s.id`,
        )
        .bind(synthetic)
        .all<{ slot: number; payload: string; carried: string }>()
      assert.equal(receipts.results.length, 100)
      assert.equal(new Set(receipts.results.map((r) => r.slot)).size, 100)
      for (const { slot, payload, carried } of receipts.results) {
        const claim = JSON.parse(payload)
        assert.equal(claim.pulseId, id)
        assert.equal(claim.revision, 2)
        assert.equal(claim.due, 1)
        assert.equal(claim.lease, claim.claimed + 90)
        if (slot % 2) assert.equal(claim.recoveredLease, at - slot)
        else assert.equal(Object.hasOwn(claim, 'recoveredLease'), false)
        assert.deepEqual(JSON.parse(carried), claim)
      }
      const stats = await db
        .prepare(
          `
      SELECT count(*) AS scans, count(distinct owner) AS owners,
        max(json_extract(payload,'$.claim.batch')) AS batches,
        count(distinct json_extract(payload,'$.claim.batch')) AS groupsSeen,
        sum(json_extract(payload,'$.claim.pool')=5) AS pooled,
        max(json_extract(payload,'$.reads.activity.sharedOk')) AS shared,
        min(json_extract(payload,'$.entries')) AS smallest
      FROM paper_test_events WHERE kind='SCANNED' AND json_extract(payload,'$.claim.pulseId')=?`,
        )
        .bind(id!)
        .first<Record<string, number>>()
      assert(stats && stats.batches >= 20 && stats.batches <= 100)
      assert.deepEqual(stats, {
        scans: 100,
        owners: 100,
        batches: stats.batches,
        groupsSeen: stats.batches,
        pooled: 100,
        shared: 99,
        smallest: 2,
      })
      assert.deepEqual(requests, ['data-api.polymarket.com/v2/activity', 'clob.polymarket.com/books'])
      assert.deepEqual(
        await db
          .prepare(
            `
      SELECT COUNT(DISTINCT a.owner) AS owners, COUNT(h.id) AS histories, SUM(json_array_length(h.entries)) AS entries
      FROM paper_accounts a JOIN paper_history h USING(owner)
      WHERE a.owner LIKE 'test:bulk-%' AND revision=3 AND failures=0 AND lease=0
        AND json_extract(portfolio,'$.cash')=950000000`,
          )
          .first(),
        { owners: 100, histories: 100, entries: 200 },
      )
      assert.notEqual(await wake(), id)
      assert.equal(requests.length, 2)
    },
  )

  await t.test('test-log pages by UTF-8 payload bytes and owner without losing the tail', async () => {
    const peer = 'test:peer'
    await db.batch([
      db
        .prepare('INSERT INTO paper_accounts(owner,email_tag,created,portfolio) VALUES(?,?,?,?)')
        .bind(peer, peer, at, JSON.stringify(account)),
      db
        .prepare('INSERT INTO paper_test_accounts(owner,run,slot,created,expires) VALUES(?,?,?,?,?)')
        .bind(peer, run, slot - 1, at, expires),
    ])
    // Generate large JSON inside the isolated DB. Two hex digits per zero
    // byte become two three-byte characters. A character count would admit
    // several reports in one response. Keep an unrelated owner's ID both
    // between our records and after the very last one.
    const insert = (bytes: number, recipient = slot) => {
      const padding = bytes - Buffer.byteLength('{"pad":""}')
      return db
        .prepare(
          `INSERT INTO paper_test_events(owner,recorded,kind,payload)
         SELECT owner,?,'PAGE_FIXTURE','{"pad":"' || replace(hex(zeroblob(?)), '0', '界') || ? || '"}'
         FROM paper_test_accounts WHERE run=? AND slot=? RETURNING id`,
        )
        .bind(at, Math.floor(padding / 6), 'x'.repeat(padding % 6), run, recipient)
    }
    const tail = Array.from({ length: 40 }, () => 24)
    const pages = [[1_200_000, 300_000], [1_200_000, 24], [1_500_001], tail]
    const operations = pages.flat().map((size) => insert(size))
    operations.splice(1, 0, insert(24, slot - 1))
    operations.push(insert(24, slot - 1))
    const receipts = (await db.batch(operations)) as { results: { id: number }[] }[]
    const expected = receipts
      .filter((_, index) => index !== 1 && index !== receipts.length - 1)
      .map((r) => r.results[0].id)
    const seen: number[] = []
    let after = stopped.events.at(-1).id
    for (const [index, sizes] of [...pages, []].entries()) {
      const { data } = await api({ ...log, after, historyAfter: report.history[0].id })
      assert.equal(data.progress.slot, slot)
      assert.deepEqual(data.history, [])
      assert.equal(data.more, index < pages.length - 1)
      const events = data.events as { id: number; kind: string; payload: { pad: string } }[]
      assert.deepEqual(
        events.map((e) => Buffer.byteLength(JSON.stringify(e.payload))),
        sizes,
      )
      for (const e of events) {
        assert.equal(e.kind, 'PAGE_FIXTURE')
        assert(e.id > after)
        seen.push(e.id)
        after = e.id
      }
    }
    assert.deepEqual(seen, expected)
    assert.equal(requests.length, 2)
  })
})

test('a clean D1 restores the synthetic ledger and sequence without reviving a revoked ranking', async (t) => {
  const source = await startWorker()
  const now = Math.floor(Date.now() / 1000)
  const older = syntheticFrame('month', now - 20, 3)
  const latest = { ...older, generation: now - 1 }
  const read = async (runtime: Runtime) => {
    const response = await runtime.dispatchFetch(origin + '/api/v4/discover/?action=verification', {
      headers: { 'X-OddsFlock': 'discover' },
    })
    assert.equal(response.status, 200)
    return ((await response.json()) as { status: string; frame?: typeof latest }[])[2]
  }
  let restore
  try {
    const db = await source.getD1Database('DB')
    await migrate(db)
    await seedAccount(db)
    await publish(db, older, validRankings, now)
    await publish(db, latest, validRankings, now)
    assert.deepEqual((await read(source)).frame, latest)
    await revoke(db, latest.stream, latest.generation, now)
    assert.deepEqual(await read(source), { status: 'INVALID' })
    restore = await referenceCopy(t, db)
  } finally {
    await source.dispose()
  }
  const restored = await startWorker()
  t.after(() => restored.dispose())
  const db = await restored.getD1Database('DB')
  await migrate(db)
  assert.deepEqual(await read(restored), { status: 'PENDING' })
  await restore(db)
  assert.deepEqual(await read(restored), { status: 'INVALID' })
  // After the comparison the next synthetic append must skip the old gap.
  const next = await db
    .prepare("INSERT INTO paper_history(owner,recorded,entries) VALUES('demo',50,'[]') RETURNING id")
    .first<{ id: number }>()
  assert.equal(next?.id, 18)
})
