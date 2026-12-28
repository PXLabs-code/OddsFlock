/**
 * Optional, local-only release check. Use Node >=22.19 with an existing
 * `npm run build:worker` output. Install the emulator outside the project:
 *
 *   PX_D1_TOOLS="$(mktemp -d)"
 *   npm install --prefix "$PX_D1_TOOLS" --no-save --ignore-scripts --no-audit --no-fund miniflare@5.20261217.1
 *   PX_D1_TOOLS="$PX_D1_TOOLS" node --import tsx tests/d1.integration.ts
 *
 * The test itself needs no network, deployment credentials or persistent D1.
 * Only the compiled origin literal changes in memory for the loopback Host.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { parseSiweMessage } from 'viem/siwe'
import { getAddress, hashTypedData } from 'viem/utils'
import { localWorkerSource } from './wallet-worker-lab'
import { createForecast, forecastData, forecastPath } from '../src/v31/directory/sign'
import { seriesBook } from '../src/v31/series/registry'
import type { WalletDatabase, WalletSession } from '../src/web3/auth/store'

const host = '127.0.0.1'
const port = 3528
const origin = `https://${host}:${port}`

// Keep the optional emulator out of the application's dependency graph.
type Runtime = {
  dispatchFetch(url: string, init?: RequestInit): Promise<Response>
  getD1Database(name: string): Promise<WalletDatabase>
  dispose(): Promise<void>
}
async function startWorker(
  localOrigin = origin,
  readOnly = false,
  outboundService: (request: Request) => Response = () => new Response(null, { status: 403 }),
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
      bindings: { WALLET_READ_ONLY: readOnly ? '1' : '0' },
      outboundService,
    }),
  )
}

async function migrate(db: WalletDatabase) {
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

type Payload = { message?: string; session?: WalletSession | null; contracts?: string[]; error?: string }
test('packaged Worker and fresh D1 enforce SIWE, the bookmark limit and guarded logout', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.dispose())
  const db = await worker.getD1Database('DB')
  const signer = privateKeyToAccount(generatePrivateKey())
  const challenge = { action: 'challenge', chainId: 84538453, address: signer.address, expected: null }
  async function post(body: object, cookie = '', from = origin) {
    const response = await worker.dispatchFetch(origin + '/api/wallet/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: from, Cookie: cookie },
      body: JSON.stringify(body),
    })
    assert(response.headers.get('cache-control')?.includes('no-store'))
    const issued = response.headers.get('set-cookie')
    if (issued) {
      // Test the flags without including bearer values in assertion reports.
      assert(/^__Host-px-wallet=[0-9a-f]{64};/.test(issued))
      assert(issued.includes('Path=/;') && issued.includes('HttpOnly; SameSite=Strict; Secure'))
    }
    return {
      status: response.status,
      cookie: issued?.split(';', 1)[0],
      data: (await response.json()) as Payload,
    }
  }
  const page = await worker.dispatchFetch(origin + '/web3/')
  assert.equal(page.status, 200)
  assert.equal(
    page.headers.get('content-security-policy')?.match(/connect-src ([^;]+)/)?.[1],
    "'self' https://rpc.vibes.base.org",
  )
  assert((await page.text()).includes('OddsFlock'))
  assert.equal((await post(challenge)).status, 503)
  await migrate(db)
  assert.equal((await post(challenge, '', 'https://localhost:3528')).status, 403)
  for (const chainId of [1, 8453, 42431, 84532, 11155111]) {
    const denied = await post({ ...challenge, chainId })
    assert.equal(denied.status, 400)
    assert.equal(denied.data.error, 'chain')
    assert(!denied.cookie)
  }

  async function login(attempts: number) {
    const issued = await post(challenge)
    assert.equal(issued.status, 200)
    const { message } = issued.data
    assert(message && issued.cookie)
    const fields = parseSiweMessage(message)
    assert(fields.uri === origin + '/' && fields.domain === new URL(origin).host)
    assert(fields.address === signer.address && fields.chainId === challenge.chainId)
    const proof = { action: 'verify', message, signature: await signer.signMessage({ message }) }
    const replies = await Promise.all(Array.from({ length: attempts }, () => post(proof, issued.cookie)))
    const successes = replies.filter((r) => r.status === 200)
    assert.equal(successes.length, 1)
    assert.equal(replies.filter((r) => r.status === 401 && !r.cookie).length, attempts - 1)
    const { cookie, data } = successes[0]
    assert(cookie && cookie !== issued.cookie)
    assert(data.session?.address === signer.address && data.session.chainId === challenge.chainId)
    return { cookie, expected: data.session }
  }

  const { cookie, expected } = await login(6)
  assert.deepEqual((await post({ action: 'saved', expected }, cookie)).data.contracts, [])
  const addresses = Array.from({ length: 16 }, (_, i) =>
    getAddress('0x' + (0xdeadbeef + i).toString(16).padStart(40, '0')),
  )
  const writes = await Promise.all(
    addresses.map((contract) => post({ action: 'save', contract, expected }, cookie)),
  )
  assert.equal(writes.filter((r) => r.status === 200).length, 12)
  assert.equal(writes.filter((r) => r.status === 409 && r.data.error === 'limit').length, 4)
  const saved = (await post({ action: 'saved', expected }, cookie)).data.contracts
  assert(saved && saved.length === 12)
  assert.deepEqual(new Set(saved), new Set(addresses.filter((_, i) => writes[i].status === 200)))
  // The API caps its SELECT, so independently check the actual number of rows.
  const rows = await db.prepare('SELECT COUNT(*) AS n FROM wallet_saved_contracts').first<{ n: number }>()
  assert.equal(rows?.n, 12)

  const later = await login(1)
  assert.notEqual(later.expected.expiresAt, expected.expiresAt)
  for (const action of ['saved', 'save', 'remove', 'logout']) {
    const params = action === 'save' || action === 'remove' ? { contract: saved[0] } : {}
    const stale = await post({ action, expected, ...params }, later.cookie)
    assert.equal(stale.status, 409)
    assert.equal(stale.data.error, 'changedSession')
    assert(!stale.cookie)
  }
  const current = (action: string, contract?: string) =>
    post({ action, expected: later.expected, contract }, later.cookie)
  assert.deepEqual((await current('saved')).data.contracts, saved)
  assert.deepEqual((await current('remove', saved[0])).data.contracts, saved.slice(1))
  assert.deepEqual((await current('save', saved[0])).data.contracts, saved)
  const revoked = await current('logout')
  assert.equal(revoked.status, 200)
  assert(!revoked.cookie)
  assert.equal((await current('saved')).status, 409)
  assert.equal((await post({ action: 'session' }, later.cookie)).data.session, null)
  assert.deepEqual((await post({ action: 'session' }, cookie)).data.session, expected)

  // The same previously logged-in browser must never get two replacement
  // Set-Cookie responses. Race a second time with the abandoned challenge.
  let previous = cookie
  for (const snapshot of [expected, null]) {
    const round = await Promise.all(
      Array.from({ length: 3 }, () => post({ ...challenge, expected: snapshot }, previous)),
    )
    const winners = round.filter((r) => r.status === 200 && r.cookie)
    assert.equal(winners.length, 1)
    assert.equal(round.filter((r) => r.status === 409 && !r.cookie).length, 2)
    assert(winners[0].cookie)
    previous = winners[0].cookie
  }
})
test('the Worker stop rejects proofs and forecasts before D1 consumption', async (t) => {
  const worker = await startWorker(origin, true)
  t.after(() => worker.dispose())
  const db = await worker.getD1Database('DB')
  await migrate(db)
  const post = (path: string, action: string) =>
    worker.dispatchFetch(origin + path, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    })
  for (const action of ['challenge', 'verify', 'save', 'remove']) {
    const response = await post('/api/wallet/', action)
    assert.equal(response.status, 403)
    assert(!response.headers.has('set-cookie'))
    assert.equal((await response.json()).error, 'readOnly')
  }
  assert.equal((await post(forecastPath, 'publish')).status, 403)
  assert.equal((await post('/api/wallet/', 'logout')).status, 200)
  const rows = await db.prepare('SELECT COUNT(*) AS n FROM wallet_logins').first<{ n: number }>()
  assert.equal(rows?.n, 0)
})

// Only the local HTTP forecast fixture accepts a development origin.
// Keep these requests in the emulator and disallow all outbound fetches.
test('packaged forecast publication is atomic, immutable and isolated from sign-in and request counts', async (t) => {
  const published = `http://${host}:${port}`
  const worker = await startWorker(published)
  t.after(() => worker.dispose())
  const db = await worker.getD1Database('DB')
  await migrate(db)
  const fresh = seriesBook
    .flatMap((s) =>
      s.catalogue.map((m, i) => ({ series: s.slug, marketId: i + 1, closesAt: m.closesAt })),
    )
    .find((m) => m.closesAt > Date.now() / 1000 + 600)
  const read = async (path: string) => worker.dispatchFetch(published + path)
  const stats = async () => {
    const response = await read('/api/v31/activity/')
    assert.equal(response.status, 200)
    return (await response.json()) as {
      available: boolean
      totals: { requests: number; clientErrors: number; succeeded: number }
    }
  }
  const before = await stats()
  assert.equal(before.available, true)
  assert.equal(before.totals.requests, 0)
  assert.equal((await read('/api/v31/series/')).status, 200)
  assert.equal((await read('/api/v31/agents/?scope=public')).status, 200)
  if (!fresh) {
    t.diagnostic('No currently open term. Offline signature and SQLite checks run separately.')
    return
  }
  const signer = privateKeyToAccount(generatePrivateKey())
  const input = createForecast({
    series: fresh.series,
    marketId: fresh.marketId,
    yesBps: 6100,
    agent: signer.address,
  })
  const data = forecastData(input, published)
  const signed = { ...input, signature: await signer.signTypedData(data) }
  async function send(payload: object, from = published) {
    const r = await worker.dispatchFetch(published + forecastPath, {
      method: 'POST',
      headers: { Origin: from, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    assert(!r.headers.has('set-cookie'))
    assert.equal(r.headers.get('access-control-allow-origin'), published)
    assert.match(r.headers.get('cache-control') ?? '', /no-store/)
    return {
      status: r.status,
      data: (await r.json()) as {
        accepted: boolean
        duplicate: boolean
        digest: string
        error?: { code: string }
      },
    }
  }
  assert.equal((await send(signed, 'https://wrong.example')).status, 403)
  assert.equal((await send({ ...signed, yesBps: 6200 })).status, 403)
  assert.equal((await send({ ...signed, order: 'buy' })).status, 400)
  const rows = await Promise.all([send(signed), send(signed), send(signed)])
  assert.deepEqual(
    rows.map((x) => x.status),
    [200, 200, 200],
  )
  assert(rows.every((x) => x.data.accepted && x.data.digest === hashTypedData(data)))
  assert.equal(rows.filter((x) => !x.data.duplicate).length, 1)
  const other = { ...input, yesBps: 6200 }
  const conflict = await send({
    ...other,
    signature: await signer.signTypedData(forecastData(other, published)),
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.data.error?.code, 'FORECAST_LOCKED')
  const selected = await db
    .prepare('SELECT COUNT(*) AS n, MIN(yes_bps) AS original FROM v31_forecasts')
    .first<{ n: number; original: number }>()
  assert.equal(selected?.n, 1)
  assert.equal(selected?.original, 6100)
  const res = await read('/api/v31/profile/?id=' + signer.address)
  assert.equal(res.status, 200)
  const profile = (await res.json()) as {
    agent: { address: string; rank: number | null; predictions: { signature: string }[] }
  }
  assert.equal(profile.agent.address, signer.address)
  assert.equal(profile.agent.rank, null)
  assert.equal(profile.agent.predictions.length, 1)
  assert.equal(profile.agent.predictions[0].signature, signed.signature)
  let after = await stats()
  for (let i = 0; i < 20 && after.totals.requests < 10; i++) {
    await new Promise((r) => setTimeout(r, 30))
    after = await stats()
  }
  assert.equal(after.totals.requests, 10)
  assert.equal(after.totals.succeeded, 6)
  assert.equal(after.totals.clientErrors, 4)
  assert(!JSON.stringify(after).includes(signer.address))
  assert(!JSON.stringify(after).includes(signed.signature))
  assert.equal((await stats()).totals.requests, after.totals.requests)
})

test('public discovery works inside workerd, keeps credentials local and refuses redirects', async (t) => {
  const hosts: string[] = []
  const mf = await startWorker(origin, true, (req) => {
    const url = new URL(req.url)
    hosts.push(url.hostname)
    if (req.headers.has('authorization') || req.headers.has('cookie')) throw Error('credential forwarded')
    if (url.hostname === 'predict.olas.network')
      return Response.json({
        agentType: 'polystrat',
        rankBy: 'pnl',
        window: '30d',
        totalRanked: 0,
        updatedAt: new Date(1700000000000).toISOString(),
        agents: [],
      })
    if (url.searchParams.get('time_period') === 'day')
      return Response.redirect('https://forbidden.invalid/')
    if (url.pathname === '/v2/positions') {
      if (url.searchParams.get('status') !== 'CLOSED') return new Response(null, { status: 400 })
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
  assert.equal((await read('wallet', 'week')).status, 200)
  assert.equal((await read('agent', '30d')).status, 200)
  assert.equal((await read('wallet', 'day')).status, 502)
  assert.deepEqual(hosts, ['data-api.polymarket.com', 'predict.olas.network', 'data-api.polymarket.com'])
  const stats = await mf.dispatchFetch(
    origin + '/api/v4/discover/?action=stats&source=wallet&window=week&address=0x' + '2'.repeat(40),
    { headers: { 'X-OddsFlock': 'discover' } },
  )
  assert.equal(stats.status, 200)
  assert.equal(((await stats.json()) as { reason: string }).reason, '暂无平仓')
})
