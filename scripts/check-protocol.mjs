/**
 * Live, read-only OddsFlock protocol check. No private key, signer or direct RPC client.
 * Run from a checkout after npm ci. Keep the official test tools outside the app bundle.
 *
 *   npm install --prefix scripts/protocol-check --no-save --no-package-lock --ignore-scripts \
 *     @modelcontextprotocol/sdk@1.32.3 @apidevtools/swagger-parser@12.1.0 ajv@8.21.0 ajv-formats@3.0.1
 *   node scripts/check-protocol.mjs --offline
 *   node scripts/check-protocol.mjs
 *
 * --offline runs in-memory discovery, both contract schemas, V2 replay and the
 * saved local V3 receipt schema checks. No servers, wallets or network needed.
 * For live reads, PX_V3_FROM can select an existing test EOA with gas.
 * PX_V3_RECEIPT optionally overrides the public release's V3 buy receipt.
 *
 * TARGET defaults to http://127.0.0.1:3517. Set it to your own HTTPS site origin to test a release.
 * PX_PROTOCOL_TOOLS can point at a different isolated npm prefix.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { require as load } from 'tsx/cjs/api'

const tools = createRequire(
  resolve(process.env.PX_PROTOCOL_TOOLS || 'scripts/protocol-check', 'package.json'),
)
const { Client } = tools('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = tools('@modelcontextprotocol/sdk/client/streamableHttp.js')
const Swagger = tools('@apidevtools/swagger-parser')
const Ajv = tools('ajv/dist/2020.js')
const addFormats = tools('ajv-formats')
const { createAgentClient, verifyIntent } = load('../packages/agent-client/index.ts', import.meta.url)
const { operations: v2Operations, mcpPath, version } = load('../src/agents/protocol.ts', import.meta.url)
const { v3Operations } = load('../src/v3/protocol.ts', import.meta.url)
const { createV3Client, publicV3, verifyV3Intent } = load(
  '../packages/agent-client/v3.ts',
  import.meta.url,
)
const { hubOps } = load('../src/v31/protocol.ts', import.meta.url)
const { createHubClient, seriesBySlug } = load('../packages/agent-client/v3.ts', import.meta.url)
const operations = [...v3Operations, ...hubOps, ...v2Operations]
const offline = process.argv.length === 3 && process.argv[2] === '--offline'
assert(offline || process.argv.length === 2, 'Use no arguments or --offline')
const localHandler = offline ? load('../src/agents/server.ts', import.meta.url).handleAgentRequest : null
const { vibenet } = load('../src/eth/deployment.ts', import.meta.url)
const { examples } = load('../src/v3/examples.ts', import.meta.url)
const from = '0xfd729F7c81C21Ad7D7CbC6FEEa968Be8dFDc3CA8' // Public liquidity provider.
const target = offline ? 'http://127.0.0.1:3517' : process.env.TARGET || 'http://127.0.0.1:3517'
const { origin } = new URL(target)
// Public deployment pins are mandatory in live mode. The offline contract
// route returns synthetic loopback identifiers without a deployed ledger.
const network = offline
  ? {
      ...publicV3,
      chainId: 31337,
      address: '0x1111111111111111111111111111111111111111',
      oracle: '0x2222222222222222222222222222222222222222',
      signer: '0x3333333333333333333333333333333333333333',
      block: 2n,
      rpc: origin,
    }
  : publicV3
const request = (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input)
  assert.equal(url.origin, origin)
  if (offline) return localHandler(new Request(input, init), origin, network)
  const timeout = AbortSignal.timeout(30000)
  return fetch(input, {
    ...init,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: init.signal ? AbortSignal.any([timeout, init.signal]) : timeout,
  })
}

// Validate the origin using the SDK before any network requests.
const rest = createAgentClient({ origin: target, fetch: request })
const rest3 = createV3Client({ origin: target, network, fetch: request })
const mcp = new Client({ name: 'oddsflock-protocol-check', version })
const ajv = new Ajv({ strict: false })
addFormats(ajv)

async function checkSchemas() {
  const response = await request(origin + '/openapi.json')
  assert.equal(response.status, 200, 'Expected a public /openapi.json')
  const spec = await response.json()
  const forecast = await request(origin + '/forecast.openapi.json')
  assert.equal(forecast.status, 200)
  const publication = await forecast.json()
  await Swagger.validate(structuredClone(publication))
  assert.deepEqual(publication.servers, [{ url: origin }])
  assert.deepEqual(Object.keys(publication.paths), ['/api/v31/forecasts/'])
  assert.equal(publication.paths['/api/v31/forecasts/'].post['x-openai-isConsequential'], true)
  assert(!Object.hasOwn(spec.paths, '/api/v31/forecasts/'))
  console.log('Independent forecast publication schema validated. No publication attempted.')
  assert.equal(spec.openapi, '3.1.0')
  assert.deepEqual(spec.servers, [{ url: origin }])
  await Swagger.validate(structuredClone(spec), { resolve: { external: false } })
  console.log('Swagger validated OpenAPI', spec.openapi)
  const transport = new StreamableHTTPClientTransport(new URL(mcpPath, origin), { fetch: request })
  await mcp.connect(transport)
  assert.equal(mcp.getServerVersion()?.version, version)
  const { tools } = await mcp.listTools()
  assert.equal(spec.info.version, version)
  assert.equal(operations.length, 20)
  const names = operations.map((o) => o.name)
  assert.deepEqual(
    tools.map((t) => t.name),
    names,
  )
  const wellKnown = await (await request(origin + '/.well-known/mcp.json')).json()
  assert.deepEqual(wellKnown.tools, names)
  assert.equal(wellKnown.version, version)
  assert.equal(tools.length, operations.length)
  assert.equal(Object.keys(spec.paths).length, operations.length)
  const schemas = new Map()
  for (const { key, name, path, method, inputSchema } of operations) {
    const entry = spec.paths[path][method.toLowerCase()]
    const tool = tools.find((item) => item.name === name)
    assert.equal(entry.operationId, name)
    assert.deepEqual(entry.security, [])
    assert.equal(tool?.annotations?.readOnlyHint, true, name)
    assert.equal(tool.annotations.destructiveHint, false)
    assert.deepEqual(tool.inputSchema, inputSchema)
    if (method === 'POST')
      assert.deepEqual(entry.requestBody.content['application/json'].schema, inputSchema)
    else
      assert.deepEqual(
        entry.parameters,
        Object.entries(inputSchema.properties).map(([name, schema]) => ({
          name,
          in: 'query',
          required: inputSchema.required.includes(name),
          schema,
        })),
      )
    const schema = entry.responses['200'].content['application/json'].schema
    assert.deepEqual(tool.outputSchema, schema)
    const family = name.startsWith('v3_') ? 'v3' : name.startsWith('v31_') ? 'v31' : 'v2'
    schemas.set(family + '/' + key, { name, validate: ajv.compile(schema) })
  }
  console.log('MCP', transport.protocolVersion, 'and REST agree on all 20 tool schemas')
  return schemas
}

function caller(channel, schemas, family) {
  const sdk = family === 'v3' ? rest3 : rest
  return async (key, args = {}) => {
    const { name, validate } = schemas.get(family + '/' + key)
    let data
    if (channel === 'REST') data = await sdk[key](args)
    else {
      const result = await mcp.callTool({ name, arguments: args })
      const text = JSON.parse(result.content[0].text)
      if (result.isError) throw Error(name + ' failed: ' + text.error.code)
      data = result.structuredContent
      assert.deepEqual(data, text)
      // Reuse the SDK's local verification without a second RPC or comparing different blocks.
      const transport = { origin, fetch: async () => Response.json(data) }
      const checker =
        family === 'v3' ? createV3Client({ ...transport, network }) : createAgentClient(transport)
      assert.deepEqual(await checker[key](args), data)
    }
    assert(validate(data), channel + ' ' + name + ' ' + ajv.errorsText(validate.errors))
    console.log(channel, name, 'OK')
    return data
  }
}

async function exerciseHub(channel, schemas) {
  const client = createHubClient({ origin, fetch: request })
  for (const { name, key } of hubOps) {
    if (key === 'status' && offline) continue
    const args =
      key === 'series'
        ? { asset: 'BTC', after: Math.floor(Date.now() / 1000) + 180 }
        : key === 'status'
          ? { series: 'daily' }
          : key === 'agents'
            ? { scope: 'internal' }
            : key === 'profile'
              ? { scope: 'internal', id: 's01' }
              : {}
    const { validate } = schemas.get('v31/' + key)
    let data
    if (channel === 'MCP') {
      const result = await mcp.callTool({ name, arguments: args })
      assert(!result.isError, JSON.stringify(result.content).slice(0, 190))
      data = result.structuredContent
      assert.deepEqual(data, JSON.parse(result.content[0].text))
      assert.deepEqual(
        await createHubClient({ origin, fetch: async () => Response.json(data) }).call(key, args),
        data,
      )
    } else data = await client.call(key, args)
    assert(validate(data), ajv.errorsText(validate.errors))
    if (key === 'agents') assert(data.agents.length === 50 && data.summary.trades === 10400)
    if (key === 'profile') assert(data.agent.predictions.length === 104)
    console.log(channel, name, 'OK')
  }
  if (!offline) {
    const slug = 'daily'
    const net = seriesBySlug(slug).net
    const api = createV3Client({ origin, series: slug, fetch: request })
    const book =
      channel === 'MCP'
        ? (await mcp.callTool({ name: 'v3_list_markets', arguments: { series: slug } })).structuredContent
        : await api.markets()
    assert.equal(book.contract, net.address)
    assert.equal(book.count, seriesBySlug(slug).catalogue.length)
    console.log(channel, 'pinned daily series OK')
  }
}
async function exerciseV2(channel, schemas) {
  const call = caller(channel, schemas, 'v2')
  const contract = await call('contract')
  assert.equal(contract.chainId, 84538453)
  assert.equal(contract.contract, vibenet.address)
  const simulation = await call('simulate', { orders: [{ action: 'buy', side: 'YES', shares: 100 }] })
  assert.equal(simulation.mode, 'simulation')
  assert.equal(simulation.currency, 'ETH')
  assert.equal(simulation.ifYes.payoutWei, '100000000000000')
  assert.equal(BigInt(simulation.ifYes.pnlWei), 100000000000000n - BigInt(simulation.netCostWei))
  assert.equal(BigInt(simulation.ifNo.pnlWei), -BigInt(simulation.netCostWei))
  if (offline) return
  const receipt = await call('receipt', { hash: vibenet.rounds[0] })
  assert.equal(receipt.status, 'confirmed')
  assert.equal(receipt.action, 'openRound')
  assert.equal(receipt.marketId, 1)
  assert.equal(receipt.from, from)
  assert.equal(receipt.valueWei, contract.seedWei)
  const { markets } = await call('markets')
  const active = markets.find((m) => m.status === 'open' && Date.parse(m.closesAt) > Date.now() + 30000)
  assert(active, 'No active round with at least 30 seconds left. Quote and prepare were not verified.')
  const { marketId } = active
  const order = { action: 'buy', side: 'NO', shares: 100, marketId }
  const wallet = await call('portfolio', { from, marketId })
  const { amountWei } = await call('quote', order)
  const intent = {
    ...order,
    from,
    expectedWei: amountWei,
    limitWei: amountWei,
    expectedNonce: wallet.nonce,
  }
  const result = await call('prepare', intent)
  assert.equal(result.mode, 'unsigned')
  assert.equal(result.broadcast, false)
  assert.equal(BigInt(result.transaction.value), BigInt(amountWei))
  assert.deepEqual(verifyIntent(intent, result), result.transaction)
  console.log(channel, 'unsigned buy verified', { marketId, amountWei, broadcast: result.broadcast })
}

async function exerciseV3(channel, schemas) {
  const call = caller(channel, schemas, 'v3')
  const contract = await call('contract')
  assert.equal(contract.contract, network.address)
  assert.equal(contract.chainId, network.chainId)
  assert.equal(contract.currency, 'pxUSDC')
  assert.equal(contract.decimals, 6)
  if (offline) return
  // Use only a public example hash as a source of an existing test address.
  // The full live check never has access to the caller's private key.
  const published = examples.find((tx) => tx.action === 'buy') ?? examples[0]
  const hash = process.env.PX_V3_RECEIPT || published?.hash
  const receipt = hash ? await call('receipt', { hash }) : undefined
  if (receipt) {
    assert.equal(receipt.status, 'confirmed')
    if (!process.env.PX_V3_RECEIPT) assert.equal(receipt.action, published.action)
  }
  const walletAddress = process.env.PX_V3_FROM || receipt?.from || from
  const book = await call('markets')
  const resolved = book.markets.find((m) => m.status === 'resolved')
  if (resolved && network.chainId === 84538453) {
    const review = await call('recheck', { marketId: resolved.marketId })
    assert.equal(review.proofHash, resolved.proofHash)
    assert.equal(review.result, resolved.result)
    assert.equal(review.priceE8, resolved.priceE8)
    console.log(
      channel,
      'Historical exchange comparison',
      review.status,
      'outcome changed',
      review.resultChanged,
    )
  }
  const active = book.markets.find((m) => m.status === 'open' && m.closesAt > book.block.time + 30)
  assert(
    active,
    'No active V3 market with at least 30 seconds left. Quote and prepare were not verified.',
  )
  const { marketId } = active
  const info = await call('oracle', { marketId })
  assert.equal(info.asset, active.asset)
  assert.equal(info.sources.length, 3)
  const wallet = await call('portfolio', { from: walletAddress, marketId })
  const order = { marketId, action: 'buy', side: 'YES', shares: 2 }
  const quote = await call('quote', order)
  const intent = wallet.faucetClaimed
    ? {
        ...order,
        from: walletAddress,
        expectedNonce: wallet.nonce,
        expectedMicro: quote.amountMicro,
        limitMicro: quote.amountMicro,
      }
    : { from: walletAddress, action: 'faucet' }
  const plan = await call('prepare', intent)
  assert.equal(plan.transaction.value, '0x0')
  assert.equal(plan.broadcast, false)
  assert.deepEqual(verifyV3Intent(intent, plan, network), plan.transaction)
  if (!receipt) {
    await assert.rejects(
      () => call('receipt', { hash: vibenet.rounds[0] }),
      (e) => e.code === 'RECEIPT_MISMATCH' || e.message === 'v3_get_receipt failed: RECEIPT_MISMATCH',
    )
    console.log(
      channel,
      'V3 refused the V2 transaction hash. Set PX_V3_RECEIPT for a positive V3 receipt check.',
    )
  }
}

try {
  if (offline)
    globalThis.fetch = async () => {
      throw Error('Unexpected network access')
    }
  const schemas = await checkSchemas()
  if (offline) {
    const { validate } = schemas.get('v3/receipt')
    for (const id of ['delta', 'atlas', 'nova']) {
      const path = new URL('../docs/evidence/agent-' + id + '.json', import.meta.url)
      const { receipts } = JSON.parse(readFileSync(path, 'utf8'))
      assert.equal(receipts.length, 5)
      for (const receipt of receipts) assert(validate(receipt), ajv.errorsText(validate.errors))
    }
    console.log('15 isolated V3 receipt records match the published schema')
  }
  for (const channel of ['REST', 'MCP']) {
    await exerciseHub(channel, schemas)
    await exerciseV3(channel, schemas)
    await exerciseV2(channel, schemas)
  }
} finally {
  await mcp.close()
}
