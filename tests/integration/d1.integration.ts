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
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import type { Database } from '@/database/store'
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
        const { createHmac } = await import('node:crypto')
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
