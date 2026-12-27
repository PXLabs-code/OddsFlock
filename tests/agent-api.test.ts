// Exercise the actual Request/Response handlers entirely in memory.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { ServiceError, published, version } from '../src/agents/protocol'
import { v3Operations, prefix } from '../src/v3/protocol'
import { publicV3 } from '../src/v3/config'
import { contractV3 } from '../src/v3/execute'
import { createV3Client } from '../packages/agent-client/v3'
import { createHash } from 'node:crypto'
import { after, mock, test } from 'node:test'
import { createAgentClient } from '../packages/agent-client'
import { AgentReader } from '../src/agents/markets'
import { handleAgentRequest, isAgentPath } from '../src/agents/server'
import { vibenet } from '../src/eth/deployment'

test('GitHub agent instructions exactly match the public discovery document', async () => {
  const source = await readFile(new URL('../skills/oddsflock/SKILL.md', import.meta.url), 'utf8')
  const live = await handleAgentRequest(new Request(published + '/skill.md'), published)
  assert.equal(live.status, 200)
  assert.equal(source, await live.text())
})
const origin = 'https://agent.example'
const modern = '2026-07-28'
const legacy = '2025-11-25'
const api = '/api/v1/'
const mcp = '/api/mcp/'
const retired =
  /\bPX\b|Tempo Moderato|Base Sepolia|amountCents|balanceCents|startingCents|limitCents|expectedCents/
const legacyTools = [
  'list_markets',
  'get_quote',
  'get_portfolio',
  'prepare_transaction',
  'simulate_strategy',
  'get_receipt',
  'get_contract',
]
const v3Tools = [
  'v3_list_markets',
  'v3_get_quote',
  'v3_get_portfolio',
  'v3_prepare_transaction',
  'v3_get_receipt',
  'v3_get_contract',
  'v3_get_oracle',
  'v3_recheck_prices',
]
const hubNames = [
  'v31_list_series',
  'v31_get_status',
  'v31_get_activity',
  'v31_list_agents',
  'v31_get_agent',
]
const tools = [...v3Tools, ...hubNames, ...legacyTools]
const network = mock.method(globalThis, 'fetch', async () => {
  throw Error('No external requests')
})
after(() => {
  const calls = network.mock.callCount()
  mock.restoreAll()
  assert.equal(calls, 0)
})
const local: typeof fetch = (url, init) => handleAgentRequest(new Request(url, init), origin)
const post = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
})
async function call(path: string, init?: RequestInit, status = 200) {
  assert(isAgentPath(path.split('?')[0]))
  const response = await local(origin + path, init)
  assert.equal(response.status, status, path)
  assert(!response.headers.has('set-cookie') && !response.headers.has('access-control-allow-credentials'))
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.match(response.headers.get('content-security-policy')!, /frame-ancestors 'none'/)
  if (status !== 200 || init?.method === 'POST')
    assert.match(response.headers.get('cache-control')!, /no-store/)
  return response
}
const json = async (path: string) => (await call(path)).json()

test('Discovery documents, skill digest, OpenAPI and tool directory describe one public service', async () => {
  for (const path of ['/api/wallet', '/api/wallet/', '/admin/', '/web3/']) assert(!isAgentPath(path))
  const info = await json(api)
  assert.deepEqual(
    info.operations.map((op: { name: string }) => op.name),
    legacyTools,
  )
  assert.equal(info.auth, 'none')
  assert.equal(info.signing, 'external-only')
  assert.equal(info.chainId, 84538453)
  assert.equal(info.currency, 'ETH')
  assert.equal(info.weiPerShare, '1000000000000')
  assert.equal(info.seedWei, '10000000000000000')
  assert.equal(info.broadcast, false)
  assert.equal(info.links.mcp, origin + mcp)
  assert.equal(info.links.v3, origin + prefix)
  const v3 = await json(prefix)
  assert.deepEqual(
    v3.tools.map((o: { name: string }) => o.name),
    v3Tools,
  )
  assert.equal(v3.version, '3.1.0')
  assert.equal(v3.asset, 'pxUSDC')
  assert.equal(v3.chainId, 84538453)
  assert.equal(v3.testnet, true)
  assert.equal(v3.mcp, origin + mcp)
  assert.equal(v3.openapi, origin + '/openapi.json')
  const contract = await json(api + 'contract/')
  assert.deepEqual(await createAgentClient({ origin, fetch: local }).contract(), contract)
  assert.equal(contract.rpc, 'https://rpc.vibes.base.org')
  assert.equal(contract.contract, vibenet.address)
  assert.deepEqual(
    new Set(contract.actions),
    new Set(['buy', 'sell', 'openRound', 'settleRound', 'claim', 'claimLiquidity']),
  )
  const payable = contract.abi.filter(
    (item: { stateMutability?: string }) => item.stateMutability === 'payable',
  )
  assert.deepEqual(payable.map((f: { name: string }) => f.name).sort(), ['buy', 'openRound'])
  const spec = await json('/openapi.json')
  assert.doesNotMatch(JSON.stringify(spec), retired)
  assert.deepEqual(spec.servers, [{ url: origin }])
  assert.equal(Object.keys(spec.paths).length, tools.length)
  assert.equal(spec.info.version, version)
  assert.equal(version, '3.1.0')
  assert.equal(tools.length, 20)
  const hub = await json('/api/v31/')
  assert.deepEqual(
    hub.tools.map((t: { name: string }) => t.name),
    hubNames,
  )
  for (const { url, name } of hub.tools) {
    const entry = spec.paths[new URL(url).pathname].get
    assert.equal(entry.operationId, name)
    assert.deepEqual(entry.security, [])
  }
  for (const { url, method, name } of [...v3.tools, ...info.operations]) {
    const op = spec.paths[new URL(url).pathname][method.toLowerCase()]
    assert.equal(op.operationId, name)
    assert.deepEqual(op.security, [])
    assert.equal(op.tags[0], name.startsWith('v3_') ? 'V3 · Test pxUSDC' : 'V2 · Test ETH')
  }
  const manifest = await json('/.well-known/mcp.json')
  assert.deepEqual(manifest.tools, tools)
  assert.equal(manifest.protocolVersion, modern)
  assert.equal(manifest.version, version)
  assert.match(manifest.description, /test pxUSDC/)
  assert.equal(manifest.url, origin + mcp)
  const catalog = await json('/.well-known/api-catalog')
  assert.equal(catalog.linkset[0]['service-desc'][0].href, origin + '/openapi.json')
  assert.deepEqual(
    catalog.linkset.map((l: { anchor: string }) => l.anchor),
    ['/api/v31/', prefix, api, mcp].map((p) => origin + p),
  )
  const index = await json('/.well-known/agent-skills/index.json')
  const skill = await (await call(index.skills[0].url)).text()
  assert.doesNotMatch(skill, retired)
  assert.match(skill, /verifyV3Intent and preflightV3/)
  assert.match(skill, /0x0/)
  assert(!skill.includes('0x' + '0'.repeat(40)))
  const full = await (await call('/llms-full.txt')).text()
  for (const t of tools) assert(full.includes('### ' + t + '\n'))
  for (const op of v3Operations)
    assert(skill.includes(op.name) && skill.includes(op.method + ' ' + op.path))
  if (publicV3.block > 0n) {
    for (const pin of [
      publicV3.address,
      publicV3.oracle,
      publicV3.signer,
      publicV3.runtimeHash,
      publicV3.oracleHash,
    ])
      assert(skill.includes(pin))
  } else assert.match(skill, /pending/i)
  assert.equal(index.skills[0].digest, 'sha256:' + createHash('sha256').update(skill).digest('hex'))
  assert.equal((await json('/.well-known/skills/index.json')).skills[0].name, 'oddsflock')
  for (const path of ['/skill.md', '/SKILL.md', '/.well-known/skills/oddsflock/SKILL.md'])
    assert.equal(await (await call(path)).text(), skill)
  for (const path of ['/robots.txt', '/sitemap.xml', '/llms.txt', '/llms-full.txt']) {
    const document = await call(path)
    const text = await document.text()
    assert(text.includes(origin + '/'))
    if (path.startsWith('/llms')) assert(text.includes(origin + prefix + 'markets/?status=open'))
    assert.doesNotMatch(text, retired)
    assert.match(document.headers.get('cache-control')!, /public/)
    assert.equal(await (await call(path, { method: 'HEAD' })).text(), '')
  }
})

test('REST allows anonymous reads and rejects malformed or oversized requests before chain I/O', async () => {
  const headers = { Origin: 'https://client.example' }
  assert.equal(
    (await call(api + 'contract/', { headers })).headers.get('access-control-allow-origin'),
    '*',
  )
  await call(api + 'simulate/', { method: 'OPTIONS', headers }, 204)
  await call(api + 'unknown/', undefined, 404)
  await call(api + 'simulate/', undefined, 405)
  await call(api + 'quote/?marketId=1&marketId=2', undefined, 400)
  await call(api + 'markets/?marketId=0', undefined, 400)
  await call(api + 'markets/?q=' + 'x'.repeat(1025), undefined, 414)
  const path = api + 'simulate/'
  await call(path + '?q=1', post({}), 400)
  await call(path, post({}, { 'Content-Type': 'text/plain' }), 415)
  await call(path, post({}, { 'Content-Encoding': 'gzip' }), 415)
  await call(path, { ...post({}), body: '{' }, 400)
  await call(path, { ...post({}), body: new Uint8Array([255]) }, 400)
  await call(path, post('x'.repeat(16384)), 413)
  const fromAddress = '0x' + '1'.repeat(40)
  const round = { action: 'openRound', from: fromAddress, kind: 1 }
  const trade = {
    action: 'buy',
    from: fromAddress,
    marketId: 1,
    side: 'YES',
    shares: 1,
    expectedWei: '500000000000',
    limitWei: '500000000000',
    expectedNonce: '0',
  }
  for (const input of [
    { action: 'faucet', from: fromAddress },
    round,
    { ...round, confirmSeedWei: 1e16 },
    { ...round, confirmSeedWei: '9999999999999999' },
    { ...trade, expectedWei: 500000000000 },
    { ...trade, limitWei: '0500000000000' },
    { ...trade, value: '0x1' },
  ])
    await call(api + 'prepare/', post(input), 400)
  for (const from of ['0x' + '0'.repeat(40), vibenet.address]) {
    await call(api + 'portfolio/', post({ from }), 400)
    await call(api + 'prepare/', post({ from, action: 'claim', marketId: 1 }), 400)
  }
})

function rpc(method: string, params: Record<string, unknown> = {}, version = modern) {
  const headers: Record<string, string> = { 'MCP-Protocol-Version': version }
  if (version === modern) {
    headers['MCP-Method'] = method
    if (method === 'tools/call') headers['MCP-Name'] = String(params.name)
    params = { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': modern } }
  }
  return post({ jsonrpc: '2.0', method, id: 7, params }, headers)
}
test('Modern discovery and legacy initialization agree on tool schemas and read-only policy', async () => {
  const discover = await (await call('/mcp', rpc('server/discover'))).json()
  assert(discover.result.supportedVersions.includes(modern))
  assert.doesNotMatch(discover.result.instructions, retired)
  assert.match(discover.result.instructions, /v3_list_markets/)
  const spec = await json('/openapi.json')
  for (const protocolVersion of [legacy, '2025-06-18', '2025-03-26']) {
    const params = { protocolVersion, capabilities: {}, clientInfo: { name: 'local-sdk', version: '1' } }
    const init = await (
      await call(mcp, post({ jsonrpc: '2.0', id: 1, method: 'initialize', params }))
    ).json()
    assert.equal(init.result.protocolVersion, protocolVersion)
  }
  await call(mcp, post({ jsonrpc: '2.0', method: 'notifications/initialized' }), 202)
  for (const version of [modern, legacy]) {
    const { id, result } = await (await call(mcp, rpc('tools/list', {}, version))).json()
    assert.equal(id, 7)
    assert.deepEqual(
      result.tools.map((tool: { name: string }) => tool.name),
      tools,
    )
    for (const tool of result.tools) {
      assert(tool.annotations.readOnlyHint && !tool.annotations.destructiveHint)
      assert.equal(tool.inputSchema.additionalProperties, false)
      assert.equal(tool.outputSchema.type, 'object')
      const op = v3Operations.find((o) => o.name === tool.name)
      if (op) {
        const http = spec.paths[op.path][op.method.toLowerCase()]
        assert.deepEqual(tool.inputSchema, op.inputSchema)
        assert.deepEqual(http.responses['200'].content['application/json'].schema, tool.outputSchema)
        assert.equal(tool.outputSchema.properties.currency.const, 'pxUSDC')
        assert.equal(tool.outputSchema.properties.decimals.const, 6)
        if (op.method === 'POST')
          assert.deepEqual(http.requestBody.content['application/json'].schema, op.inputSchema)
        if (op.key === 'prepare') {
          assert.equal(tool.outputSchema.properties.transaction.properties.value.const, '0x0')
          assert.equal(tool.outputSchema.properties.broadcast.const, false)
        }
      }
    }
  }
  await call(mcp, post({}, { Origin: 'https://client.example' }), 403)
  const invalid = async (input: RequestInit, code: number, status = 400) => {
    assert.equal((await (await call(mcp, input, status)).json()).error.code, code)
  }
  await invalid({ ...post({}), body: '{' }, -32700)
  await invalid(rpc('tools/list', {}, 'unknown'), -32022)
  await invalid(
    post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'MCP-Protocol-Version': modern }),
    -32020,
  )
  await invalid(rpc('initialize'), -32601, 404)
  const mismatch = rpc('tools/call', { name: 'simulate_strategy' })
  await invalid({ ...mismatch, headers: { ...mismatch.headers, 'MCP-Name': 'get_contract' } }, -32020)
  await invalid(rpc('tools/call', { name: 'unknown' }), -32602)
  await invalid(rpc('tools/call', { name: 'unknown' }, legacy), -32602, 200)
})

test('A no-wallet replay matches the SDK, REST and both MCP transports, including order errors', async () => {
  const input = {
    orders: [
      { action: 'buy', side: 'YES', shares: 100 },
      { action: 'sell', side: 'YES', shares: 40 },
    ],
  } as const
  const rest = await (await call(api + 'simulate/', post(input))).json()
  assert.equal(rest.mode, 'simulation')
  assert.equal(rest.currency, 'ETH')
  assert(!('balanceWei' in rest) && !('startingWei' in rest))
  assert.doesNotMatch(JSON.stringify(rest), retired)
  assert.equal(rest.yesShares, 60)
  assert.equal(rest.ifYes.payoutWei, '60000000000000')
  assert.equal(rest.ifYes.pnlWei, String(BigInt(rest.ifYes.payoutWei) - BigInt(rest.netCostWei)))
  assert.equal(rest.ifNo.pnlWei, String(-BigInt(rest.netCostWei)))
  assert.deepEqual(
    await createAgentClient({ origin, fetch: local }).simulate({ orders: [...input.orders] }),
    rest,
  )
  const invalid = { orders: [input.orders[1]] }
  const failed = await (await call(api + 'simulate/', post(invalid), 422)).json()
  assert.equal(failed.error.code, 'INSUFFICIENT_SHARES')
  for (const version of [modern, legacy]) {
    const replay = async (args: object) => {
      const init = rpc('tools/call', { name: 'simulate_strategy', arguments: args }, version)
      return (await (await call(mcp, init)).json()).result
    }
    const ok = await replay(input)
    assert.deepEqual(ok.structuredContent, rest)
    assert.deepEqual(JSON.parse(ok.content[0].text), rest)
    const error = await replay(invalid)
    assert(error.isError)
    assert.deepEqual(JSON.parse(error.content[0].text), failed)
  }
})

test('An unavailable chain yields bounded retry guidance without disclosing the upstream error', async (t) => {
  t.mock.method(AgentReader, 'open', async () => {
    throw Error('internal detail')
  })
  const response = await call(api + 'markets/', undefined, 503)
  assert.equal(response.headers.get('retry-after'), '10')
  const { error } = await response.json()
  assert.equal(error.code, 'RPC_UNAVAILABLE')
  assert(!error.message.includes('internal detail'))
  assert.equal(error.retryAfterSeconds, 10)
})

test('MCP tool errors include safe machine-readable cooldowns on both transports', async (t) => {
  let cause: Error
  const attempts = t.mock.method(AgentReader, 'open', async () => {
    throw cause
  })
  for (const [status, seconds] of [
    [503, 10],
    [429, 600],
    [404, undefined],
    [409, undefined],
  ] as const) {
    cause = new ServiceError('TEST_ERROR', 'Failed', status, 123456789)
    const response = await call(api + 'markets/', undefined, status)
    const expected = await response.json()
    assert.equal(response.headers.get('Retry-After'), seconds === undefined ? null : String(seconds))
    assert.equal(expected.error.retryAfterSeconds, seconds)
    for (const v of [modern, legacy]) {
      const result = (await (await call(mcp, rpc('tools/call', { name: 'list_markets' }, v))).json())
        .result
      assert.equal(result.isError, true)
      assert.equal(result.structuredContent, undefined)
      assert.deepEqual(JSON.parse(result.content[0].text), expected)
    }
  }
  assert.equal(attempts.mock.callCount(), 12)
})

test('V3 contract information uses verified release pins or fails closed across REST and MCP', async () => {
  const tool = async () =>
    (await (await call(mcp, rpc('tools/call', { name: 'v3_get_contract', arguments: {} }))).json()).result
  if (publicV3.block === 0n) {
    const r = await call(prefix + 'contract/', undefined, 503)
    assert.equal((await r.json()).error.code, 'UNSUPPORTED_DEPLOYMENT')
    assert.equal(r.headers.get('retry-after'), '10')
    const result = await tool()
    assert.equal(result.isError, true)
    assert.equal(JSON.parse(result.content[0].text).error.code, 'UNSUPPORTED_DEPLOYMENT')
    assert.throws(() => createV3Client({ origin, fetch: local }))
  } else {
    const expected = contractV3(publicV3)
    assert.deepEqual(await createV3Client({ origin, fetch: local }).contract(), expected)
    const result = await tool()
    assert.equal(result.isError, false)
    assert.deepEqual(result.structuredContent, expected)
    assert.deepEqual(JSON.parse(result.content[0].text), expected)
  }
  // The contract endpoint itself needs no RPC, including before publication.
  const loop = 'http://127.0.0.1:32345'
  const net = {
    ...publicV3,
    chainId: 31337,
    address: '0x1111111111111111111111111111111111111111',
    oracle: '0x2222222222222222222222222222222222222222',
    signer: '0x3333333333333333333333333333333333333333',
    block: 2n,
    rpc: loop,
  } as const
  const fetchLocal: typeof fetch = (url, init) => handleAgentRequest(new Request(url, init), loop, net)
  const expected = contractV3(net)
  assert.deepEqual(
    await createV3Client({ origin: loop, network: net, fetch: fetchLocal }).contract(),
    expected,
  )
  const result = await (
    await fetchLocal(loop + mcp, rpc('tools/call', { name: 'v3_get_contract', arguments: {} }))
  ).json()
  assert.equal(result.result.isError, false)
  assert.deepEqual(result.result.structuredContent, expected)
  assert.equal(
    (await handleAgentRequest(new Request(origin + prefix + 'contract/'), origin, net)).status,
    503,
  )
})

test('V3 rejects bad input, leaked wallet fields and crossing ETH and pxUSDC units before any network I/O', async () => {
  const from = '0x' + '1'.repeat(40)
  const order = { marketId: 1, action: 'buy', shares: 2, side: 'YES' }
  const trade = { ...order, from, expectedNonce: '0', expectedMicro: '1000001', limitMicro: '1000001' }
  const invalidRequests: Record<string, Record<string, string | number>[]> = {
    markets: [{ asset: 'OTHER' }, { status: 'paused' }, { marketId: 65 }],
    portfolio: [{ from: '0x' + '0'.repeat(40) }, { from, privateKey: 'not-a-key' }],
    quote: [
      { ...order, shares: 0 },
      { ...order, action: 'faucet' },
      { ...order, shares: 1.2 },
    ],
    prepare: [
      { ...trade, expectedWei: '10' },
      { ...trade, limitMicro: '1060000' },
      { ...trade, limitMicro: '1' },
      { ...trade, expectedMicro: 1000001 },
      { ...trade, value: '0x1' },
      { ...trade, expectedNonce: '-1' },
      { from, action: 'openRound' },
      { from, action: 'faucet', marketId: 1 },
      { from, action: 'settle', marketId: 1, proof: '0xaa' },
      { from, action: 'settle', marketId: 1 },
      { from, action: 'voidMarket', marketId: 1, proof: '0x' },
    ],
    receipt: [{ hash: '0x1234' }],
    contract: [{ address: from }],
    recheck: [
      {},
      { marketId: 65 },
      { marketId: 1, proof: '0x' },
      { marketId: 1, url: 'https://example.invalid' },
    ],
    oracle: [
      { marketId: 1, priceE8: '1' },
      { marketId: 1, url: 'https://example.invalid' },
      { marketId: 0 },
    ],
  }
  for (const op of v3Operations) {
    for (const input of invalidRequests[op.key]) {
      const params = new URLSearchParams(Object.entries(input).map(([k, v]) => [k, String(v)]))
      const res =
        op.method === 'GET'
          ? await call(op.path + '?' + params, undefined, 400)
          : await call(op.path, post(input), 400)
      assert.equal((await res.json()).error.code, 'INVALID_ARGUMENT')
      const out = await (await call(mcp, rpc('tools/call', { name: op.name, arguments: input }))).json()
      assert.equal(out.result.isError, true)
      assert.equal(JSON.parse(out.result.content[0].text).error.code, 'INVALID_ARGUMENT')
    }
  }
  await call(prefix + 'markets/?marketId=1&marketId=1', undefined, 400)
  await call(prefix + 'prepare/?action=faucet', post({ from }), 400)
  await call(prefix + 'prepare/', undefined, 405)
  await call(prefix + 'simulate/', undefined, 404)
  await call(prefix + 'quote/', { method: 'OPTIONS' }, 204)
  await call(prefix + 'prepare/', post('x'.repeat(16384)), 413)
})
