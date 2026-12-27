/**
 * Optional offline workerd/D1 regression. Install the pinned Miniflare version
 * outside this project as in tests/d1.integration.ts. All outbound traffic is
 * intercepted, including the RPC. No account or live credentials are used.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { sourceUrls, verifyProof } from '../src/v3/oracle'
import type { V3Evidence } from '../src/v3/types'
import type { WalletDatabase } from '../src/web3/auth/store'
import { btcCandles, oracleClose } from './v3-oracle-fixture'

type Runtime = {
  dispatchFetch(url: string): Promise<Response>
  getD1Database(name: string): Promise<WalletDatabase>
  dispose(): Promise<void>
}

// Exercise the actual production transports, SQL, signer and chart handler.
// Only chain state, upstream HTTP responses and the clock are deterministic.
const harness = `
import { evidence } from './src/v3/evidence'
import { historyResponse } from './src/v3/history'
import { readClient } from './src/eth/rpc'
Date.now=()=>1798343200000
export default {
  async fetch(request,env){
    const url=new URL(request.url)
    if(url.pathname==='/chain'){
      try{return Response.json(await readClient().getChainId())}
      catch{return new Response(null,{status:502})}
    }
    if(url.pathname.startsWith('/api/v3/history/'))return historyResponse(request)
    const hash=url.searchParams.get('locked')
    const reader={
      net:{chainId:84538453,oracle:env.ORACLE,signer:env.REPORTER},
      header:{block:{time:1798343200}},
      market:async()=>({asset:'BTC',closesAt:1798341900,candleEndsAt:1798341960,
        submitBefore:1798428300,sourceMarketId:hash?1:0,result:hash?'YES':null,
        priceE8:'4919665000000',proofHash:hash}),
    }
    return Response.json(await evidence(reader,1,{db:env.DB,attestationKey:hash?undefined:env.TEST_KEY}))
  }
}
`

test('Workerd with D1 serves one attestation, archived lookups and charts without following redirects', async (t) => {
  const directory = process.env.PX_D1_TOOLS
  assert(
    directory,
    'Set PX_D1_TOOLS to the temporary Miniflare directory documented in tests/d1.integration.ts',
  )
  const load = createRequire(resolve(directory, 'package.json'))
  const pkg = resolve(directory, 'node_modules/miniflare')
  assert.equal(load(pkg + '/package.json').version, '5.20261217.1')
  const { Miniflare, convertV4MiniflareOptions } = load(pkg) as {
    Miniflare: new (options: unknown) => Runtime
    convertV4MiniflareOptions(options: object): object
  }
  const source = await build({
    stdin: { contents: harness, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true,
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['worker', 'browser'],
    target: 'es2022',
    format: 'esm',
    write: false,
  })
  const key = generatePrivateKey()
  const signer = privateKeyToAccount(key).address
  const oracle = privateKeyToAccount(generatePrivateKey()).address
  const btc = oracleClose[0]
  const { coinbase, bitstamp, crypto } = btcCandles()
  const urls = sourceUrls('BTC', btc.closesAt)
  const wide = new URL(urls[0])
  wide.searchParams.set('start', String(btc.observedAt - 120))
  wide.searchParams.set('end', String(btc.observedAt + 60))
  let candleCalls = 0,
    wideCalls = 0,
    unexpectedCalls = 0
  let redirect = false
  const outboundService = async (request: Request) => {
    const url = new URL(request.url)
    if (url.origin === 'https://rpc.vibes.base.org' && request.method === 'POST') {
      const body = await request.json()
      const answer = (p: { id: number; method: string }) => {
        assert.equal(p.method, 'eth_chainId')
        return { jsonrpc: '2.0', id: p.id, result: '0x' + (84538453).toString(16) }
      }
      const response = Array.isArray(body) ? body.map(answer) : answer(body)
      return Response.json(
        response,
        redirect ? { status: 302, headers: { location: 'https://invalid.test/' } } : {},
      )
    }
    if (url.href === wide.href) {
      wideCalls++
      if (wideCalls === 1)
        return new Response('limited', { status: 429, headers: { 'Retry-After': '1' } })
      return Response.json(coinbase)
    }
    const index = urls.indexOf(url.href)
    if (index !== -1) {
      candleCalls++
      return Response.json([coinbase, bitstamp, crypto][index])
    }
    if (
      url.origin === 'https://api.exchange.coinbase.com' &&
      url.searchParams.get('granularity') === '900'
    ) {
      if (redirect) return Response.redirect('https://invalid.test/', 302)
      return Response.json(
        Array.from({ length: 96 }, (_, i) => [1798342200 - i * 900, 40, 60, 50, 51, 1]),
      )
    }
    if (url.origin === 'https://www.bitstamp.net' && url.searchParams.get('step') === '900')
      return Response.redirect('https://invalid.test/', 302)
    unexpectedCalls++
    return new Response(null, { status: 403 })
  }
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      script: source.outputFiles[0].text,
      modules: true,
      host: '127.0.0.1',
      port: 0,
      cf: {},
      compatibilityDate: '2026-01-01',
      bindings: { ORACLE: oracle, REPORTER: signer, TEST_KEY: key },
      d1Databases: ['DB'],
      outboundService,
    }),
  )
  t.after(() => worker.dispose())
  const db = await worker.getD1Database('DB')
  await db.batch([db.prepare(await readFile('drizzle/0001_observations.sql', 'utf8'))])
  const get = (path: string) => worker.dispatchFetch('https://127.0.0.1' + path)
  const report = async (path: string): Promise<V3Evidence> => (await get(path)).json()
  const records = await Promise.all([1, 2, 3].map((i) => report('/oracle?i=' + i)))
  const first = records[0]
  assert(first.proof && first.proofHash)
  assert(
    records.every(
      (r) => r.state === 'ready' && r.proof === first.proof && r.proofHash === first.proofHash,
    ),
  )
  assert.deepEqual(
    await verifyProof({ chainId: 84538453, signer, oracle }, 'BTC', btc.closesAt, first.proof),
    btc,
  )
  const stored = await db
    .prepare('SELECT COUNT(*) AS n, MAX(length(proof)) AS size FROM v3_observations')
    .first<{ n: number; size: number }>()
  assert.equal(stored?.n, 1)
  assert.equal(stored.size, 386)
  const before = candleCalls
  const checked = wideCalls
  assert(checked >= 2, 'The rate-limited venue recovers without a redirect or a different close')
  const archived = await report('/oracle?locked=' + first.proofHash)
  assert.equal(archived.state, 'resolved')
  assert.equal(archived.proof, first.proof)
  assert.equal(candleCalls, before)
  assert.equal(wideCalls, checked)
  const chart = await (await get('/api/v3/history/?asset=BTC&range=1D')).json()
  assert.equal(chart.source, 'Coinbase Exchange')
  assert.equal(chart.points.length, 96)
  assert.equal(await (await get('/chain')).json(), 84538453)
  redirect = true
  assert.equal((await get('/api/v3/history/?asset=ETH&range=1D')).status, 503)
  assert.equal((await get('/chain')).status, 502)
  assert.equal(unexpectedCalls, 0)
})
