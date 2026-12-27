import assert from 'node:assert/strict'
import { test } from 'node:test'
import Ajv from 'ajv'
import { hashTypedData, numberToHex, zeroHash } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { handleAgentRequest } from '../src/agents/server'
import { V3Reader } from '../src/v3/reader'
import type { V3Market } from '../src/v3/types'
import { activity, countHttp } from '../src/v31/directory/activity'
import { createForecast, forecastData } from '../src/v31/directory/sign'
import { keeperSnapshot, type KeeperStage } from '../src/v31/keeper/status'
import { hubOps, hubOutputs } from '../src/v31/protocol'
import { seriesBySlug, seriesDirectory } from '../src/v31/series/registry'
import { localDatabase } from '../src/web3/auth/local'
import { startFixture } from './v3-harness/fixture'

const local = 'http://localhost:3060'
const foreign = 'https://reader.example'
const ajv = new Ajv({ allErrors: true })
const validators = new Map(hubOps.map(({ key }) => [key, ajv.compile(hubOutputs[key])]))
function check(key: string, value: unknown, valid = true) {
  const validate = validators.get(key)!
  assert.equal(validate(value), valid, key + ' ' + ajv.errorsText(validate.errors))
}
async function get(path: string, db?: ReturnType<typeof localDatabase>, status = 200) {
  const response = await handleAgentRequest(
    new Request(local + path, { headers: { origin: foreign } }),
    local,
    undefined,
    { db },
  )
  assert.equal(response.status, status, path)
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.equal(response.headers.has('access-control-allow-credentials'), false)
  return response.json()
}
function mcp(method: string, params: object, origin = local) {
  return handleAgentRequest(
    new Request(local + '/api/mcp/', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    local,
  )
}

test('each read-only hub tool carries the complete REST schema across origins', async () => {
  const spec = await get('/openapi.json')
  const { result } = await (await mcp('tools/list', {})).json()
  assert.equal(hubOps.length, 5)
  for (const { key, path, name } of hubOps) {
    const tool = result.tools.find((t: { name: string }) => t.name === name)
    assert.equal(tool.annotations.readOnlyHint, true)
    const schema = spec.paths[path].get.responses['200'].content['application/json'].schema
    assert.equal(schema.additionalProperties, false)
    assert.deepEqual(tool.outputSchema, schema)
    assert.deepEqual(schema, hubOutputs[key])
    assert(!JSON.stringify(schema).includes('"$ref"'))
  }
  // The CORS exception for public reads must not grant access to the POST transport.
  assert.equal((await mcp('tools/list', {}, foreign)).status, 403)
})

test('series discovery validates every pinned deployment and the distinct v3 and factory fields', async () => {
  const payload = await get('/api/v31/series/')
  check('series', payload)
  assert.deepEqual(payload.series, seriesDirectory())
  const reply = await (await mcp('tools/call', { name: 'v31_list_series', arguments: {} })).json()
  assert.deepEqual(reply.result.structuredContent, payload)
  const after = seriesBySlug('btc-hour-a')!.catalogue[0].closesAt - 10
  const found = await get('/api/v31/series/?asset=BTC&after=' + after)
  check('series', found)
  const tools = await (
    await mcp('tools/call', { name: 'v31_list_series', arguments: { asset: 'BTC', after } })
  ).json()
  assert.deepEqual(tools.result.structuredContent, found)
  assert.equal(found.next.markets.length, 5)
  const none = await get('/api/v31/series/?asset=BTC&after=4102444800')
  check('series', none)
  assert.equal(none.next.closesAt, null)
  assert.equal(none.next.markets.length, 0)
  const v3 = seriesDirectory().find((s) => s.slug === 'v3')!
  const daily = seriesDirectory().find((s) => s.slug === 'daily')!
  for (const patch of [
    { slug: 'BTC/USD' },
    { contract: '0x123' },
    { assets: ['BTC', 'BTC'] },
    { assets: ['UNKNOWN'] },
    { firstCutoff: '2026-01-01' },
    { lastCutoff: 1.5 },
    { path: 'https://untrusted.example/' },
    { factory: undefined },
    { periodSeconds: null },
  ]) {
    check('series', { ...payload, series: [{ ...daily, ...patch }] }, false)
  }
  check('series', { ...payload, series: [{ ...v3, automatic: false }] }, false)
})

test('verified loopback book and all seven keeper states preserve typed timestamps, prices and locks', async (t) => {
  const fixture = await startFixture()
  t.after(() => fixture.stop())
  const response = await handleAgentRequest(
    new Request(fixture.origin + '/api/v31/status/', { headers: { origin: foreign } }),
    fixture.origin,
    fixture.network,
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  const snapshot = await response.json()
  check('status', snapshot)
  assert.equal(snapshot.chainId, 31337)
  assert.equal(snapshot.series, 'v3')
  const reader = await V3Reader.open(fixture.network)
  const book = await reader.markets({})
  await reader.confirm()
  const base = book.markets[1]
  const proofHash = numberToHex(1, { size: 32 })
  const lock = { sourceMarketId: 1, proofHash, priceE8: base.targetE8 }
  const cases: [KeeperStage, number, Partial<V3Market>][] = [
    ['open', base.closesAt - 1, {}],
    ['waiting', base.closesAt, {}],
    ['eligible', base.candleEndsAt + 600, {}],
    ['shared', base.submitBefore, lock],
    ['voidable', base.submitBefore, {}],
    ['resolved', base.submitBefore, { ...lock, result: 'YES' }],
    ['void', base.submitBefore, { result: 'VOID' }],
  ]
  for (const [stage, time, overrides] of cases) {
    const data = {
      series: 'v3',
      ...keeperSnapshot({
        ...book,
        block: { ...book.block, time },
        markets: [{ ...base, ...overrides }],
      }),
    }
    const row = data.markets[0]
    assert.equal(row.state, stage)
    check('status', data)
    for (const patch of [
      { marketId: 0 },
      { targetE8: 1 },
      { priceE8: 0 },
      { eligibleAt: '1' },
      { proofHash: row.sourceMarketId ? zeroHash : proofHash },
      { action: row.action === null ? 'settle' : null },
      { nextCheckAt: row.nextCheckAt === null ? time : null },
    ]) {
      check('status', { ...data, markets: [{ ...row, ...patch }] }, false)
    }
  }
  for (const patch of [
    { block: { ...snapshot.block, height: 2 } },
    { reporterDelay: 0 },
    { counts: { ...snapshot.counts, shared: -1 } },
    { series: 'v3/' },
  ])
    check('status', { ...snapshot, ...patch }, false)
})

test('empty, unavailable and populated HTTP counters and public boards are distinct', async () => {
  const db = localDatabase()
  const absent = await get('/api/v31/activity/')
  const empty = await activity(db)
  assert.equal(absent.available, false)
  assert.equal(empty.available, true)
  check('activity', absent)
  check('activity', empty)
  await countHttp(db, 'mcp', 429, Date.now())
  const active = await get('/api/v31/activity/', db)
  assert.equal(active.totals.rateLimited, 1)
  check('activity', active)
  check('activity', { ...active, available: false }, false)
  for (const available of [true, false]) {
    const result = await get('/api/v31/agents/', available ? db : undefined)
    assert.equal(result.summary.available, available)
    assert.equal(result.summary.retentionBps, null)
    assert.equal(result.summary.retentionD30Bps, null)
    assert.deepEqual(result.agents, [])
    check('agents', result)
    check('agents', { ...result, scope: 'internal' }, false)
    if (!available) check('agents', { ...result, summary: { ...result.summary, wallets: 1 } }, false)
  }
  const missing = await get('/api/v31/profile/?id=0x' + '1'.repeat(40), db, 404)
  assert.equal(missing.error.code, 'AGENT_NOT_FOUND')
  check('profile', missing, false)
})

test('internal strategy data cannot be substituted for public forecasts', async () => {
  const board = await get('/api/v31/agents/?scope=internal')
  const profile = await get('/api/v31/profile/?scope=internal&id=s01')
  check('agents', board)
  check('profile', profile)
  check('agents', { ...board, scope: 'public' }, false)
  check('profile', { ...profile, scope: 'public' }, false)
  check('profile', { ...profile, markets: undefined }, false)
  check('agents', { ...board, summary: { ...board.summary, chainId: 84538453 } }, false)
})

test('public profile distinguishes a signed forecast, pending scores and verified results', async (t) => {
  // Keep this deterministic after the pinned round closes. Only the in-memory
  // database is used, and any refresh of an expired forecast remains offline.
  t.mock.method(V3Reader, 'open', async () => {
    throw Error('offline')
  })
  const db = localDatabase()
  const account = privateKeyToAccount(generatePrivateKey())
  const series = seriesBySlug('daily')!
  const input = createForecast(
    { series: series.slug, marketId: 1, yesBps: 7200, agent: account.address },
    series.catalogue[0].closesAt - 1800,
  )
  const data = forecastData(input, local)
  const signature = await account.signTypedData(data)
  const m = data.message
  await db.batch([
    db
      .prepare('INSERT INTO v31_forecasts VALUES(84538453,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(
        series.net.address,
        series.slug,
        m.marketId,
        m.agent.toLowerCase(),
        m.asset,
        m.closesAt,
        m.targetE8.toString(),
        m.yesBps,
        m.issuedAt,
        m.expiresAt,
        m.issuedAt,
        local,
        zeroHash,
        hashTypedData(data),
        signature,
      ),
  ])
  const path = '/api/v31/profile/?id=' + account.address
  const pending = await get(path, db)
  check('agents', await get('/api/v31/agents/', db))
  check('profile', pending)
  assert.equal(pending.agent.brierE8, null)
  assert.equal(pending.agent.predictions[0].signature, signature)
  check('profile', { ...pending, markets: [] }, false)
  check('profile', { ...pending, agent: { ...pending.agent, brierE8: 0 } }, false)
  const hash = numberToHex(2, { size: 32 })
  await db.batch([
    db
      .prepare('INSERT INTO v31_results VALUES(?,?,?,?,?,?,?,?)')
      .bind(
        series.net.address,
        m.marketId,
        'YES',
        hash,
        String(m.targetE8),
        '20',
        hash,
        m.closesAt + 660,
      ),
  ])
  const scored = await get(path, db)
  assert.equal(scored.agent.brierE8, 7840000)
  assert.equal(scored.agent.rank, null)
  check('agents', await get('/api/v31/agents/?scope=public', db))
  check('profile', scored)
  const prediction = scored.agent.predictions[0]
  for (const patch of [
    { proofHash: null },
    { origin: 'https://example.com/path' },
    { signature: zeroHash },
    { yesBps: 10001 },
  ]) {
    check(
      'profile',
      { ...scored, agent: { ...scored.agent, predictions: [{ ...prediction, ...patch }] } },
      false,
    )
  }
})
