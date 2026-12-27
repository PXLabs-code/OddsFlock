import { outputs } from './openapi'
import { execute, errorPayload, safeError } from './execute'
import { isRecord, legacyVersions, mcpVersion, operations, tools, version } from './protocol'

const supportedVersions = [mcpVersion, ...legacyVersions]
const serverInfo = { name: 'predictx', title: 'PredictX · Agent Prediction Markets', version }
const capabilities = { tools: { listChanged: false } }
const instructions =
  'Base Vibenet test ETH only. Use list_markets first, or simulate_strategy for an ETH scenario before gas. All tools are read-only. Never share private keys. Verify unsigned calldata and risk limits with your own signer.'
const metadata = { 'io.modelcontextprotocol/serverInfo': serverInfo }
const cache = { ttlMs: 300000, cacheScope: 'public' }
const proto = 'io.modelcontextprotocol/protocolVersion'
export type RpcId = string | number | null
export function rpcError(id: RpcId, code: number, message: string, status = 400, data?: object) {
  return Response.json(
    { jsonrpc: '2.0', id, error: { code, message, ...(data && { data }) } },
    { status },
  )
}
function validId(id: unknown): id is string | number {
  return typeof id === 'number'
    ? Number.isSafeInteger(id)
    : typeof id === 'string' && id.length > 0 && id.length <= 128
}
export async function handleMcp(request: Request, raw: unknown) {
  if (
    !isRecord(raw) ||
    raw.jsonrpc !== '2.0' ||
    typeof raw.method !== 'string' ||
    (raw.id !== undefined && !validId(raw.id)) ||
    (raw.params !== undefined && !isRecord(raw.params))
  )
    return rpcError(null, -32600, 'Invalid Request')
  const params: Record<string, unknown> = isRecord(raw.params) ? raw.params : {}
  const id = validId(raw.id) ? raw.id : null
  const { method } = raw
  const h = request.headers
  const versionHeader = h.get('mcp-protocol-version')
  const versionBody = isRecord(params._meta) ? params._meta[proto] : undefined
  const modern = versionHeader === mcpVersion || versionBody === mcpVersion
  const methodHeader = h.get('mcp-method')
  const nameHeader = h.get('mcp-name')
  const mismatch = () => rpcError(id, -32020, 'MCP metadata headers must match the request body.')
  if (versionBody !== undefined && versionBody !== versionHeader) return mismatch()
  if (versionHeader && !supportedVersions.includes(versionHeader))
    return rpcError(id, -32022, 'Unsupported protocol version', 400, {
      supported: supportedVersions,
      requested: versionHeader.slice(0, 64),
    })
  if (
    (methodHeader !== null && methodHeader !== method) ||
    (nameHeader !== null && (method !== 'tools/call' || nameHeader !== params.name)) ||
    (modern &&
      (!versionHeader || !versionBody || !methodHeader || (method === 'tools/call' && !nameHeader)))
  )
    return mismatch()
  if (id === null) {
    if (!method.startsWith('notifications/')) return rpcError(null, -32600, 'Missing id')
    return new Response(null, { status: 202 })
  }
  const ok = (result: object) => Response.json({ jsonrpc: '2.0', id, result })
  switch (method) {
    case 'server/discover':
      return ok({ supportedVersions, capabilities, instructions, ...cache, _meta: metadata })
    case 'initialize': {
      if (modern) return rpcError(id, -32601, 'Use server/discover', 404)
      const preferred = params.protocolVersion
      return ok({
        protocolVersion:
          typeof preferred === 'string' && legacyVersions.includes(preferred)
            ? preferred
            : legacyVersions[0],
        serverInfo,
        capabilities,
        instructions,
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({
        tools: tools.map((tool, i) => ({ ...tool, outputSchema: outputs[operations[i].key] })),
        ...(modern && { ...cache, _meta: metadata }),
      })
    case 'tools/call': {
      const op = operations.find((t) => t.name === params.name)
      if (!op || ('arguments' in params && !isRecord(params.arguments)))
        return rpcError(id, -32602, 'Unknown tool or invalid arguments', modern ? 400 : 200)
      try {
        const result = await execute(op.key, params.arguments ?? {})
        return ok({
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        })
      } catch (e) {
        const error = safeError(e)
        return ok({
          content: [{ type: 'text', text: JSON.stringify(errorPayload(error)) }],
          isError: true,
        })
      }
    }
    default:
      return rpcError(id, -32601, 'Method not found', modern ? 404 : 200)
  }
}
