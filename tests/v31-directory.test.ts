import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress, hashTypedData, zeroHash, type Address, type Hash } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { handleAgentRequest } from '../src/agents/server'
import { published } from '../src/agents/protocol'
import { localDatabase } from '../src/web3/auth/local'
import { seriesBySlug, seriesDirectory } from '../src/v31/series/registry'
import { createForecast, forecastData, forecastPath, walletForecastJson } from '../src/v31/directory/sign'
import { checkTrade } from '../src/v31/directory/publish'
import { publicScores } from '../src/v31/directory/scores'
import { activity } from '../src/v31/directory/activity'
import type { V3Receipt } from '../src/v3/types'

const local = 'http://localhost:3060'
const invoke = (db: ReturnType<typeof localDatabase>, path: string, body?: unknown, origin = local) => {
  return handleAgentRequest(
    new Request(
      local + path,
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin },
            body: JSON.stringify(body),
          },
    ),
    local,
    undefined,
    { db },
  )
}
const make = async (series = 'daily', marketId = 1, at?: number) => {
  const account = privateKeyToAccount(generatePrivateKey())
  const m = seriesBySlug(series)!.catalogue[marketId - 1]
  const time = at ?? Math.min(m.closesAt - 1800, Math.floor(Date.now() / 1000))
  const input = createForecast({ series, marketId, yesBps: 7200, agent: account.address }, time)
  const data = forecastData(input, local)
  const signature = await account.signTypedData(data)
  return { input, data, signed: { ...input, signature }, account }
}
test('static series stay pinned, REST and MCP cannot mix deployment scopes', async () => {
  const db = localDatabase()
  const list = seriesDirectory()
  assert(list.length >= 7)
  const response = await invoke(db, '/api/v31/series/')
  assert.deepEqual((await response.json()).series, list)
  for (const item of list) {
    const link = item.path + 'contract/'
    const exact = await invoke(db, link)
    assert.equal(exact.status, 200)
    assert.equal((await exact.json()).contract, item.contract)
    const direct = await invoke(db, '/api/v3/contract/?series=' + item.slug)
    assert.equal((await direct.json()).contract, item.contract)
    if (item.slug !== 'v3') assert.equal((await invoke(db, link + '?series=v3')).status, 400)
  }
  for (const path of [
    'series/?x=y',
    'profile/?id=s01',
    'agents/?scope=public&scope=internal',
    'status/?series=fake',
  ])
    assert.equal((await invoke(db, '/api/v31/' + path)).status, 400)
  assert.equal((await invoke(db, '/api/v31/series/wrong/contract/')).status, 404)
  const rpc = await invoke(db, '/api/mcp/', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'v3_get_contract', arguments: { series: 'daily' } },
  })
  assert.equal((await rpc.json()).result.structuredContent.contract, seriesBySlug('daily')!.net.address)
})
test('a forecast is a distinct purpose-bound EIP-712 message, not a trade', async () => {
  const { signed, input, data, account } = await make()
  const wallet = JSON.parse(walletForecastJson(input, local))
  assert.equal(wallet.domain.chainId, 84538453)
  assert.equal(wallet.domain.verifyingContract, seriesBySlug('daily')!.net.address)
  assert.equal(wallet.message.notice, data.message.notice)
  assert.equal(wallet.message.targetE8, String(data.message.targetE8))
  assert.equal(hashTypedData(wallet), hashTypedData(data))
  const altered = forecastData({ ...input, yesBps: 7201 }, local)
  assert.notEqual(hashTypedData(altered), hashTypedData(data))
  assert.notEqual(hashTypedData(forecastData(input, published)), hashTypedData(data))
  assert.equal(signed.agent, account.address)
  assert.throws(() => forecastData(input, 'https://unrelated.example'))
  assert.throws(() => forecastData({ ...input, marketId: 22 }, local))
  assert.throws(() => forecastData({ ...input, expiresAt: input.issuedAt + 301 }, local))
  assert.throws(() => forecastData({ ...input, yesBps: 10001 }))
})
test('a verifiable trade must be a matching prior buy, with confirmations', async () => {
  const { input } = await make()
  const hash = ('0x' + 'b'.repeat(64)) as Hash
  const publicInput = { ...input, tradeHash: hash }
  const receipt = {
    chainId: 84538453,
    contract: seriesBySlug(input.series)!.net.address,
    action: 'buy',
    hash,
    from: input.agent,
    marketId: 1,
    status: 'confirmed',
    confirmations: '3',
    side: 'YES',
    inclusion: { time: input.issuedAt },
  } as V3Receipt
  checkTrade(publicInput, receipt)
  for (const more of [
    { marketId: 2 },
    { confirmations: '1' },
    { side: 'NO' },
    { contract: seriesBySlug('v3')!.net.address },
    { status: 'failed' },
    { action: 'sell' },
    { hash: zeroHash },
  ]) {
    assert.throws(() => checkTrade(publicInput, { ...receipt, ...more } as V3Receipt))
  }
})
const fresh = seriesDirectory()
  .flatMap(({ slug }) => seriesBySlug(slug)!.catalogue.map((m, i) => ({ ...m, series: slug, id: i + 1 })))
  .filter((m) => m.closesAt > Date.now() / 1000 + 300)
test(
  'atomic first publication survives races, replays, cross-origin attacks and public read-back',
  { skip: fresh.length === 0 ? 'No open edition. Offline signature and SQL checks still run.' : false },
  async () => {
    const db = localDatabase()
    const m = fresh[0]
    // Use the live fixture clock. Backdating near the cutoff expires the 240s test payload.
    const { input, data, signed, account } = await make(m.series, m.id, Math.floor(Date.now() / 1000))
    assert.equal((await invoke(db, forecastPath, signed, 'https://bad.example')).status, 403)
    assert.equal((await invoke(db, forecastPath, { ...signed, yesBps: 6300 })).status, 403)
    assert.equal((await invoke(db, forecastPath, { ...signed, extra: true })).status, 400)
    assert.equal((await invoke(db, forecastPath, { ...signed, signature: zeroHash })).status, 400)
    const submissions = await Promise.all([1, 2, 3].map(() => invoke(db, forecastPath, signed)))
    const rows = await Promise.all(submissions.map((r) => r.json()))
    assert.equal(rows.filter((r) => r.accepted && !r.duplicate).length, 1)
    assert(rows.every((r) => r.digest === hashTypedData(data)))
    const next = { ...input, yesBps: 8600 }
    const newSig = await account.signTypedData(forecastData(next, local))
    assert.equal((await invoke(db, forecastPath, { ...next, signature: newSig })).status, 409)
    const other = fresh.find(
      (x) => x.closesAt === m.closesAt && x.asset === m.asset && (x.id !== m.id || x.series !== m.series),
    )
    if (other) {
      const alternate = { ...input, marketId: other.id, series: other.series }
      const signature = await account.signTypedData(forecastData(alternate, local))
      assert.equal((await invoke(db, forecastPath, { ...alternate, signature })).status, 409)
    }
    const read = await invoke(db, '/api/v31/profile/?id=' + signed.agent)
    const result = await read.json()
    assert.equal(read.status, 200, result.error?.code)
    assert.equal(result.agent.address, signed.agent)
    assert.equal(result.agent.rank, null)
    assert.equal(result.agent.predictions.length, 1)
    assert.equal(result.agent.predictions[0].result, null)
    assert.equal(result.agent.predictions[0].signature, signed.signature)
    const counters = await activity(db)
    assert(counters.totals.requests >= 9)
    assert(!JSON.stringify(counters).includes(signed.agent))
    assert(!JSON.stringify(counters).includes(signed.signature))
  },
)

test('Brier scores, ranking threshold, voids, D7 and D30 cohorts and active addresses use distinct immutable forecasts', async () => {
  const db = localDatabase()
  const now = Math.floor(Date.now() / 1000),
    day = Math.floor(now / 86400) * 86400
  const contract = seriesBySlug('v3')!.net.address
  const agents = [1, 2, 3].map((i) => getAddress('0x' + String(i).repeat(40))) as Address[]
  const statements = []
  for (let a = 0; a < agents.length; a++)
    for (let j = 0; j < [6, 5, 1][a]; j++) {
      const age = a < 2 ? 32 : 10
      const repeat = a === 0 ? (j === 1 ? 7 : j === 2 ? 30 : 0) : 0
      const issued = day - (age - repeat) * 86400 + j
      const id = j + 1
      statements.push(
        db
          .prepare(`INSERT INTO v31_forecasts VALUES(84538453,?,'v3',?,?,'BTC',?,'1',?,?,?,?,?,?,?,?)`)
          .bind(
            contract,
            id,
            agents[a].toLowerCase(),
            day - 86400 + j,
            a === 0 ? 9000 : 6000,
            issued,
            issued + 120,
            issued,
            local,
            zeroHash,
            '0x' + String(a * 10 + j + 1).padStart(64, '0'),
            '0x' + '1'.repeat(130),
          ),
      )
      if (!a)
        statements.push(
          db
            .prepare('INSERT INTO v31_results VALUES(?,?,?,?,?,?,?,?)')
            .bind(contract, id, j === 5 ? 'VOID' : 'YES', zeroHash, '100', '20', zeroHash, day),
        )
    }
  await db.batch(statements)
  const board = await publicScores(db)
  assert('agents' in board)
  assert.equal(board.summary.wallets, 3)
  assert.equal(board.summary.scored, 11)
  assert.equal(board.summary.eligibleD7, 3)
  assert.equal(board.summary.retainedD7, 1)
  assert.equal(board.summary.retentionBps, 3333)
  assert.equal(board.summary.eligibleD30, 2)
  assert.equal(board.summary.retainedD30, 1)
  assert.equal(board.summary.retentionD30Bps, 5000)
  assert.equal(board.summary.active30d, 2)
  assert.equal(board.summary.active7d, 1)
  assert.equal(board.agents[0].brierE8, 1000000)
  assert.equal(board.agents[0].winRateBps, 10000)
  assert.equal(board.agents[0].voids, 1)
  assert.equal(board.agents[1].brierE8, 16000000)
  assert.deepEqual(
    board.agents.map((a) => a.rank),
    [1, 2, null],
  )
})
