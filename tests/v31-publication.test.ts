import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import Ajv from 'ajv'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { hashTypedData, zeroHash } from 'viem'
import * as moduleV3 from '../packages/agent-client/v3'
import { handleAgentRequest } from '../src/agents/server'
import { published } from '../src/agents/protocol'
import {
  forecastPath,
  createForecast,
  forecastData,
  prepareForecastPublication,
  checkForecastPublication,
} from '../src/v31/directory/sign'
import {
  forecastGuidePath,
  forecastPublicationExample,
  forecastSchemaPath,
  publicForecastGuide,
  publicForecastSchema,
} from '../src/v31/directory/guide'

import {
  pilotCommand,
  pilotGuide,
  pilotPath,
  walletPilot,
  walletExample,
  receiptExample,
} from '../src/v31/directory/pilot'
import { publicEvidence } from '../src/v31/evidence'

const series = 'daily'

test('public first-quote and wallet check guide use the pinned service with no account', async () => {
  const response = await handleAgentRequest(new Request(published + pilotPath))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type')!, /^text\/markdown/)
  const guide = await response.text()
  assert.equal(guide, pilotGuide())
  assert.equal(walletPilot, publicEvidence(published).walletTest.accounts.wallet)
  assert(guide.includes(pilotCommand) && guide.includes(walletExample) && guide.includes(receiptExample))
  assert.doesNotMatch(guide, /sendTransaction|personal_sign|eth_sign|0x[a-f0-9]{64}/i)
  for (const path of ['/SKILL.md', '/llms.txt']) {
    const doc = await handleAgentRequest(new Request(published + path))
    assert((await doc.text()).includes(published + pilotPath))
  }
})
const marketId = 1
const now = 1798351200

async function fixture() {
  const agent = privateKeyToAccount(generatePrivateKey())
  const input = createForecast({ series, marketId, yesBps: 6135, agent: agent.address }, now)
  const typed = forecastData(input)
  const signature = await agent.signTypedData(typed)
  const digest = hashTypedData(typed)
  const ack = {
    accepted: true,
    public: true,
    duplicate: false,
    submittedAt: now + 1,
    agent: agent.address,
    series,
    marketId,
    digest,
  }
  return { input, signature, digest, ack }
}

test('public forecast request binds origin, exact opinion and immutable disclosure fields without extra properties', async (t) => {
  t.mock.method(Date, 'now', () => now * 1000)
  const { input, signature, digest, ack } = await fixture()
  const caller = {
    ...input,
    extra: 'not-for-publication',
    toJSON() {
      throw Error('do not serialize supplied objects')
    },
  }
  const prepared = await prepareForecastPublication(caller, signature)
  assert(Object.isFrozen(prepared))
  assert.equal(prepared.url, published + forecastPath)
  assert.equal(prepared.digest, digest)
  assert.deepEqual(JSON.parse(prepared.body), { ...input, signature })
  assert.equal(checkForecastPublication(prepared, ack).submittedAt, now + 1)
  assert.equal(checkForecastPublication(prepared, { ...ack, duplicate: true }).duplicate, true)
  for (const override of [
    { yesBps: 6134 },
    { marketId: 2 },
    { series: 'weekly' },
    { agent: privateKeyToAccount(generatePrivateKey()).address },
    { issuedAt: now - 5 },
  ])
    await assert.rejects(prepareForecastPublication({ ...input, ...override }, signature), {
      code: 'INVALID_FORECAST_SIGNATURE',
    })
  await assert.rejects(prepareForecastPublication(input, signature, 'http://127.0.0.1:3100'), {
    code: 'INVALID_FORECAST_SIGNATURE',
  })
  await assert.rejects(prepareForecastPublication(input, signature, 'https://elsewhere.example'))
  await assert.rejects(prepareForecastPublication(input, zeroHash), {
    code: 'INVALID_FORECAST_SIGNATURE',
  })
})
test('expired or future publication stops before delivery. Confirmation never accepts a changed response', async (t) => {
  const { input, signature, ack } = await fixture()
  let clock = now
  t.mock.method(Date, 'now', () => clock * 1000)
  const req = await prepareForecastPublication(input, signature)
  for (const overrides of [
    { digest: zeroHash },
    { duplicate: 1 },
    { submittedAt: now - 6 },
    { submittedAt: now + 6 },
    { public: false },
    { accepted: false },
    { series: 'weekly' },
    { marketId: 7 },
    { agent: privateKeyToAccount(generatePrivateKey()).address },
  ])
    assert.throws(() => checkForecastPublication(req, { ...ack, ...overrides }), {
      code: 'UNVERIFIED_PUBLICATION',
    })
  assert.throws(() => checkForecastPublication({ ...req, url: published + '/api/wallet/' }, ack))
  clock = now - 10
  await assert.rejects(prepareForecastPublication(input, signature), { code: 'FORECAST_EXPIRED' })
  clock = input.expiresAt
  await assert.rejects(prepareForecastPublication(input, signature), { code: 'FORECAST_EXPIRED' })
  assert.throws(() => checkForecastPublication(req, { ...ack, submittedAt: input.expiresAt }))
  assert.equal(checkForecastPublication(req, ack).submittedAt, now + 1)
})

test('a separate OpenAPI describes only explicit publication and strictly validates approved requests and receipts', async () => {
  const get = async (path: string) => handleAgentRequest(new Request(published + path), published)
  const index = await (await get('/api/v31/')).json()
  assert.equal(index.publicForecast.guide, published + forecastGuidePath)
  assert.equal(index.publicForecast.openapi, published + forecastSchemaPath)
  assert.equal((await get(forecastPath)).status, 405)
  const doc = publicForecastSchema(published)
  assert.deepEqual(await (await get(forecastSchemaPath)).json(), doc)
  assert.equal(await (await get(forecastGuidePath)).text(), publicForecastGuide(published))
  assert.match(await (await get('/llms.txt')).text(), /forecast-guide\.md/)
  assert(!Object.keys((await (await get('/openapi.json')).json()).paths).includes(forecastPath))
  assert.deepEqual(Object.keys(doc.paths), [forecastPath])
  const op = doc.paths[forecastPath].post
  assert(op['x-openai-isConsequential'])
  const ajv = new Ajv()
  const body = ajv.compile(op.requestBody.content['application/json'].schema as object)
  const receipt = ajv.compile(op.responses['200'].content['application/json'].schema as object)
  const { input, signature, ack } = await fixture()
  const valid = { ...input, signature }
  assert(body(valid))
  assert(!body({ ...valid, extra: 'x' }))
  assert(!body({ ...valid, yesBps: 10001 }))
  assert(!body({ ...valid, signature: zeroHash }))
  assert(receipt(ack))
  assert(!receipt({ ...ack, accepted: false }))
})

test('public guides and schema flag the pause even on a different non-loopback host', async () => {
  for (const origin of [published, 'https://docs.example.invalid']) {
    for (const path of [forecastGuidePath, '/skill.md', '/llms.txt', '/llms-full.txt']) {
      const guide = await (await handleAgentRequest(new Request(origin + path), origin)).text()
      assert.match(guide, /Public site is read-only/)
      assert.doesNotMatch(
        guide,
        /publishApproved|ask an external signer|prepare the faucet action|only with explicit approval to disclose/i,
      )
    }
    const guide = publicForecastGuide(origin)
    assert(!guide.includes('```js'))
    assert(guide.includes(origin + '/api/v31/agents/'))
    assert(guide.includes(origin + '/en/agents/?scope=internal'))
    const op = publicForecastSchema(origin).paths[forecastPath].post
    assert(op['x-openai-isConsequential'] && op['x-oddsflock-read-only'])
    assert.match(op.summary, /paused/)
  }
  const local = 'http://localhost:3000'
  assert.equal(publicForecastGuide(local), forecastPublicationExample(local))
  assert.equal(publicForecastSchema(local).paths[forecastPath].post['x-oddsflock-read-only'], false)
})

test('offline Node.js example drafts and verifies its own signed approval entirely in a local fixture', async (t) => {
  t.mock.method(Date, 'now', () => now * 1000)
  const blocks = [...forecastPublicationExample(published).matchAll(/```js\n([\s\S]+?)\n```/g)]
  assert.equal(blocks.length, 2)
  // Execute the two static examples from this checkout with no real transport.
  const js = transformSync(blocks.map((b) => b[1]).join('\n'), { format: 'cjs' }).code
  const { input, signature, ack } = await fixture()
  let posts = 0
  const fixtureModule = { exports: {} } as {
    exports: Record<string, (...args: unknown[]) => Promise<unknown>>
  }
  runInNewContext(
    js,
    {
      module: fixtureModule,
      AbortSignal,
      require: (path: string) => {
        assert.equal(path, './v3.mjs')
        return {
          ...moduleV3,
          createV3Client: () => ({
            markets: async () => ({
              block: { time: now },
              markets: [{ closesAt: now + 3600, status: 'open' }],
            }),
          }),
        }
      },
      fetch: async (url: string, init: RequestInit) => {
        posts++
        assert.equal(url, published + forecastPath)
        assert.equal(init.redirect, 'error')
        assert.equal(init.credentials, 'omit')
        assert.equal(init.method, 'POST')
        assert.deepEqual(JSON.parse(String(init.body)), { ...input, signature })
        return Response.json(ack)
      },
    },
    { timeout: 1000 },
  )
  assert.equal(posts, 0)
  const data = (await fixtureModule.exports.draft(input)) as { input: typeof input }
  assert.deepEqual(data.input, input)
  assert.equal(posts, 0)
  const receipt = (await fixtureModule.exports.publishApproved(data.input, signature)) as {
    digest: string
  }
  assert.equal(posts, 1)
  assert.equal(receipt.digest, ack.digest)
})
