/**
 * Check the immutable, origin-bound release, then optionally compare the public
 * responses. The only live POST reads an anonymous session. No wallet challenge,
 * publication, write probe, account, price attestation or redirect is used.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { published } from '../src/agents/protocol'
import { forecastGuidePath, forecastSchemaPath, publicAccessNotice } from '../src/v31/directory/guide'
import { forecastPath } from '../src/v31/directory/sign'
import { replayAgents, getReplayAgent, replayMarkets, replaySummary } from '../src/v31/replay'
import { localDatabase } from '../src/web3/auth/local'
import type worker from '../worker/index'
import { checkAnonymousCookies } from './public-edge'

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('base64')
const pages = [
  '/',
  '/markets/',
  '/en/',
  '/agents/',
  '/en/agents/',
  '/agents/?publish=1',
  '/en/agents/?publish=1',
  '/agents/?scope=internal&id=s01',
  '/status/',
  '/en/status/',
  '/positions/',
  '/en/positions/',
  '/delegate/',
  '/en/delegate/',
  '/verify/',
  '/en/verify/',
  '/docs/',
  '/en/docs/',
  '/eth/',
  '/en/eth/',
  '/web3/',
  '/web3/?view=holdings',
  '/web3/receipts/',
  '/portfolio/',
]
type Fetcher = (r: Request) => Promise<Response>
const session = (action = 'session') =>
  new Request(published + '/api/wallet/', {
    method: 'POST',
    headers: { Origin: published, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
    redirect: 'error',
    credentials: 'omit',
  })

async function check(request: Fetcher, live: boolean, originals: Map<string, string>) {
  let managed = 0
  const fetcher: Fetcher = async (req) => {
    const response = await request(req)
    managed += checkAnonymousCookies(response.headers, live)
    return response
  }
  async function read(path: string, status = 200) {
    const res = await fetcher(new Request(published + path, { redirect: 'error', credentials: 'omit' }))
    assert.equal(res.status, status, path + ' returned ' + res.status)
    return res
  }
  const assets = new Set<string>()
  function compare(key: string, hash: string) {
    if (live) assert.equal(hash, originals.get(key), key + ' differs from the candidate build')
    else originals.set(key, hash)
  }
  for (const path of pages) {
    const res = await read(path)
    const csp = res.headers.get('content-security-policy') ?? ''
    for (const directive of ["frame-ancestors 'none'", "script-src 'self'", "object-src 'none'"])
      assert(csp.includes(directive), path + ' lacks ' + directive)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups')
    assert.equal(res.headers.get('referrer-policy'), 'same-origin')
    assert.equal(res.headers.get('x-frame-options'), 'DENY')
    compare(path + ' CSP', digest(new TextEncoder().encode(csp)))
    const body = new Uint8Array(await res.arrayBuffer())
    const hash = digest(body)
    const html = new TextDecoder().decode(body)
    if (path === '/') {
      assert.match(html, /钱包收益榜/)
      assert.match(html, /Agent 榜/)
      assert.doesNotMatch(html, /public-note|仅供公开查询和模拟|仅使用公开数据和虚拟资金/)
      assert.doesNotMatch(html, /<a\b[^>]*href="\/(?:markets|docs)\/"/)
      assert.doesNotMatch(html, /top-wallet|wallet-choice|demo-a|href="\/agents\/\?publish=1/)
    } else
      assert(
        /<button\b[^>]*data-blocked="true"/.test(html),
        path + ' must render read-only before hydration',
      )
    assert(
      !/<button\b[^>]*>[^<]*(?:钱包登录|Connect wallet)/i.test(html),
      path + ' exposed a sign-in prompt',
    )
    if (path === '/markets/' || path === '/en/') {
      assert(html.includes('vx-replay-entry'), path + ' lacks the discovery link')
      assert(!html.includes('href="/agents/?publish=1'), path + ' exposed publication')
    }
    if (path.endsWith('/docs/')) {
      assert(html.includes('data-wallet-paused'), path + ' lacks the public access notice')
      assert.doesNotMatch(html, /确认与签名|Review and sign|href="\/forecast-guide\.md"/)
      assert.match(html, /从市场查询到回执核验|From market data to receipts/)
    }
    if (path.endsWith('/verify/')) {
      assert(!html.includes('#wallet-history'), path + ' links to unavailable signer history')
      assert.match(html, /href="\/(?:en\/)?delegate\/\?series=v3"/)
    }
    compare(path, hash)
    for (const match of html.matchAll(/(?:src|href)="(\/_next\/static\/[^"?#]+?\.(?:js|css))"/g)) {
      const asset = new URL(match[1], published)
      assert.equal(asset.origin, published)
      assert(asset.pathname.startsWith('/_next/static/'))
      assets.add(asset.pathname)
    }
  }
  assert([...assets].some((path) => path.endsWith('.js')))
  assert([...assets].some((path) => path.endsWith('.css')))
  for (const path of assets) {
    const res = await read(path)
    assert.match(res.headers.get('content-type') ?? '', path.endsWith('.js') ? /javascript/ : /text\/css/)
    compare(path, digest(new Uint8Array(await res.arrayBuffer())))
  }
  const policy = await read('/api/v31/')
  assert.equal((await policy.json()).publicForecast.readOnly, true)
  for (const path of [forecastGuidePath, '/skill.md', '/llms.txt', '/llms-full.txt']) {
    const body = await (await read(path)).text()
    assert(body.includes(publicAccessNotice), path + ' lacks the public access notice')
    assert.doesNotMatch(body, /publishApproved|ask an external signer|prepare the faucet action/i)
    compare(path, digest(new TextEncoder().encode(body)))
  }
  const publication = await (await read(forecastSchemaPath)).json()
  const operation = publication.paths[forecastPath].post
  assert.equal(operation['x-oddsflock-read-only'], true)
  assert.equal(operation['x-openai-isConsequential'], true)
  compare(forecastSchemaPath, digest(new TextEncoder().encode(JSON.stringify(publication))))
  const result = await fetcher(session())
  assert.equal(result.status, 200)
  assert.match(result.headers.get('cache-control') ?? '', /no-store/)
  const data = await result.json()
  assert(data.readOnly === true && data.session === null && data.logoutSession === null)
  for (const path of ['/api/v4/', '/v4/']) await read(path, 404)
  const plans = await fetcher(
    new Request(published + '/api/v4/discover/?source=wallet&action=plans', {
      headers: { 'X-OddsFlock': 'discover' },
      redirect: 'error',
      credentials: 'omit',
    }),
  )
  assert.equal(plans.status, 200)
  assert.match(plans.headers.get('cache-control') ?? '', /no-store/)
  assert.equal(plans.headers.get('access-control-allow-origin'), null)
  assert.equal(typeof (await plans.json()).alerts, 'boolean')
  const agents = await read('/api/v31/agents/?scope=internal')
  const replay = await agents.json()
  assert.equal(replay.scope, 'internal')
  assert.equal(replay.summary.chainId, 31337)
  assert.equal(replay.agents.length, replay.summary.wallets)
  assert.deepEqual(replay.summary, replaySummary)
  assert.deepEqual(replay.agents, replayAgents)
  const sample = getReplayAgent('s01')
  assert(sample)
  const profile = await (await read('/api/v31/profile/?scope=internal&id=s01')).json()
  assert.deepEqual(profile, { scope: 'internal', agent: sample, markets: replayMarkets })
  const totals = sample.predictions.reduce(
    (sum, row) => {
      const outcome = replayMarkets[row.index].result === 'YES' ? 10_000 : 0
      sum.error += (row.yesBps - outcome) ** 2
      sum.pnl += BigInt(row.profitMicro)
      return sum
    },
    { error: 0, pnl: 0n },
  )
  assert.equal(sample.samples, sample.predictions.length)
  assert.equal(new Set(sample.predictions.map((p) => p.index)).size, sample.samples)
  assert.equal(sample.brierE8, Math.round(totals.error / sample.samples))
  assert.equal(sample.profitMicro, String(totals.pnl))
  assert.equal(sample.curveMicro.at(-1), sample.profitMicro)
  if (live) console.log('Responses with a managed Cloudflare cookie:', managed)
  console.log(
    live ? 'Live' : 'Offline',
    pages.length,
    'page URLs with matching CSP and',
    assets.size,
    'static resources, 5 discovery documents, public policy, anonymous session, private route isolation and replay verified.',
  )
}

async function main() {
  assert(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === '--live'))
  const bytes = await readFile('dist/server/index.js')
  const receipt = JSON.parse(await readFile('dist/release.json', 'utf8'))
  assert.equal(receipt.origin, published)
  assert.equal(receipt.sha256['server/index.js'], digest(bytes))
  const entry = (await import(pathToFileURL(resolve('dist/server/index.js')).href)).default
  const app = (entry.default ?? entry) as typeof worker
  const env = { DB: localDatabase(), WALLET_READ_ONLY: '0' }
  const offline: Fetcher = (r) => app.fetch(r, env)
  const hashes = new Map<string, string>()
  await check(offline, false, hashes)
  for (const action of ['challenge', 'verify', 'saved', 'save', 'remove']) {
    const res = await offline(session(action))
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error, 'readOnly')
    assert(!res.headers.has('set-cookie'))
  }
  for (const path of ['/api/v31/forecasts', '/api/v31/forecasts/']) {
    const r = await offline(
      new Request(published + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: published },
        body: '{}',
      }),
    )
    assert.equal(r.status, 403)
    assert.equal((await r.json()).error.code, 'WALLET_READ_ONLY')
  }
  console.log('Offline only: disabled wallet and forecast operations verified.')
  if (process.argv[2] === '--live')
    await check((r) => fetch(r, { signal: AbortSignal.timeout(20_000) }), true, hashes)
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message.slice(0, 250) : 'Verification failed')
  process.exitCode = 1
})
