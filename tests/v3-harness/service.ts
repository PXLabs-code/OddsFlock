import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Hex } from 'viem'
import { localChainId, localOnly } from './anvil'
import type { V3Network } from '../../src/v3/config'
import { handleAgentRequest } from '../../src/agents/server'

export async function serve(network: V3Network, fixtureProof: (marketId: number) => Promise<Hex>) {
  assert.equal(network.chainId, localChainId)
  localOnly(network.rpc)
  const requests: Record<string, number> = Object.create(null)
  let origin = ''
  const server = createServer(async (incoming, outgoing) => {
    try {
      assert(incoming.headers.host === new URL(origin).host)
      assert(!incoming.headers.origin || incoming.headers.origin === origin)
      assert(!incoming.headers.authorization && !incoming.headers.cookie)
      const target = new URL(incoming.url!, origin)
      assert.equal(target.origin, origin)
      const mcp = target.pathname === '/api/mcp/'
      assert(mcp || target.pathname.startsWith('/api/v3/'))
      const body: Buffer[] = []
      let size = 0
      for await (const chunk of incoming) {
        size += chunk.length
        assert(size <= 16_384)
        body.push(chunk)
      }
      const bytes = Buffer.concat(body)
      let route = target.pathname
      if (mcp) {
        const { method, params } = JSON.parse(bytes.toString('utf8'))
        if (method === 'tools/call') assert(/^v3_[a-z_]+$/.test(params.name))
        else
          assert(
            ['tools/list', 'initialize', 'notifications/initialized', 'server/discover'].includes(method),
          )
        route = 'MCP ' + (method === 'tools/call' ? params.name : method)
      }
      requests[route] = (requests[route] || 0) + 1
      const headers = new Headers()
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (
          typeof value === 'string' &&
          ['content-type', 'accept', 'mcp-name', 'mcp-method', 'mcp-protocol-version'].includes(name)
        )
          headers.set(name, value)
      }
      const result = await handleAgentRequest(
        new Request(target, {
          method: incoming.method,
          headers,
          body: bytes.length ? new Uint8Array(bytes) : undefined,
        }),
        origin,
        network,
        { fixtureProof },
      )
      outgoing.writeHead(result.status, Object.fromEntries(result.headers.entries()))
      outgoing.end(Buffer.from(await result.arrayBuffer()))
    } catch {
      outgoing.writeHead(400, { 'content-type': 'application/json' })
      outgoing.end('{"error":{"code":"INVALID_LOCAL_REQUEST"}}')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const stop = async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  return { origin, requests, stop }
}
