import assert from 'node:assert/strict'
import { createV3Client } from '../../packages/agent-client/v3'
import type { V3Network } from '../../src/v3/config'
import type { V3Inputs, V3Results, V3Key } from '../../src/v3/types'
import { mcpVersion } from '../../src/agents/protocol'
import { localOnly, localChainId } from '../../tests/v3-harness/anvil'
import { policies, type Agent } from './strategies'

export type Call = <K extends V3Key>(method: K, params: V3Inputs[K]) => Promise<V3Results[K]>
const tools = {
  markets: 'v3_list_markets',
  contract: 'v3_get_contract',
  quote: 'v3_get_quote',
  portfolio: 'v3_get_portfolio',
  prepare: 'v3_prepare_transaction',
  receipt: 'v3_get_receipt',
  oracle: 'v3_get_oracle',
  recheck: 'v3_recheck_prices',
} as const
export async function connect(name: Agent, origin: string, network: V3Network) {
  localOnly(origin)
  localOnly(network.rpc)
  assert.equal(network.chainId, localChainId)
  const sdk: { [K in V3Key]: (args: V3Inputs[K]) => Promise<V3Results[K]> } = createV3Client({
    origin,
    network,
  })
  const transport = policies[name].transport
  const stats: Record<string, number> = Object.create(null)
  let next = 1
  async function json(path: string, body?: object, headers: Record<string, string> = {}) {
    const result = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.timeout(15_000),
    })
    assert.equal(result.headers.has('set-cookie'), false)
    assert.match(result.headers.get('content-type') || '', /^application\/json/)
    const response = await result.json()
    if (!result.ok || response.error)
      throw new Error(
        'HTTP ' + result.status + ' ' + (response.error?.code ?? 'ERROR') + ' ' + path.split('?')[0],
      )
    return response
  }
  async function rpc(method: string, tool?: string, args?: object) {
    const id = next++
    const params = {
      _meta: { 'io.modelcontextprotocol/protocolVersion': mcpVersion },
      ...(tool ? { name: tool, arguments: args } : {}),
    }
    const message = await json(
      '/api/mcp/',
      { jsonrpc: '2.0', id, method, params },
      {
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': mcpVersion,
        'MCP-Method': method,
        ...(tool ? { 'MCP-Name': tool } : {}),
      },
    )
    assert.equal(message.id, id)
    assert.equal(message.jsonrpc, '2.0')
    if (message.result?.isError)
      throw Error(
        'Failed MCP tool ' + tool + ' ' + JSON.parse(message.result.content[0].text)?.error?.code,
      )
    if (!tool) return message.result
    assert.deepEqual(message.result.structuredContent, JSON.parse(message.result.content[0].text))
    return message.result.structuredContent
  }
  if (transport === 'MCP') {
    const discover = await rpc('server/discover')
    assert(discover.supportedVersions.includes(mcpVersion))
    const list = await rpc('tools/list')
    for (const name of Object.values(tools)) {
      assert(list.tools.some((t: { name: string }) => t.name === name))
    }
  }
  const call: Call = async <K extends V3Key>(key: K, input: V3Inputs[K]) => {
    let data: V3Results[K]
    if (transport === 'SDK') {
      data = await sdk[key](input)
    } else if (transport === 'MCP') {
      data = await rpc('tools/call', tools[key], input)
    } else {
      const route = '/api/v3/' + key + '/'
      if (key === 'portfolio' || key === 'prepare') data = await json(route, input)
      else {
        const query = new URLSearchParams()
        for (const [k, v] of Object.entries(input)) query.set(k, String(v))
        data = await json(route + (query.size ? '?' + query.toString() : ''))
      }
    }
    assert.equal(data.chainId, localChainId)
    assert.equal(data.contract, network.address)
    assert.equal(data.oracle, network.oracle)
    assert.equal(data.runtimeHash, network.runtimeHash)
    assert.equal(data.oracleHash, network.oracleHash)
    assert.equal(data.signer, network.signer)
    assert.equal(data.currency, 'pxUSDC')
    assert.equal(data.decimals, 6)
    assert.equal(data.testnet, true)
    stats[key] = (stats[key] || 0) + 1
    return data
  }
  const info = await call('contract', {})
  assert.equal(info.rpc, network.rpc)
  return { call, stats }
}
