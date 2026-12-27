import { type V3Network, assertNetwork } from '../v3/config'
import { type V3ServerOptions } from '../v3/evidence'
import { sourceCheck } from '../v3/source-check'
import { historyResponse } from '../v3/history'
import { executeV3 } from '../v3/execute'
import { v3Operations, v3Query, prefix } from '../v3/protocol'
import { discover, discoveryPaths } from './discovery'
import { handleMcp, rpcError } from './mcp'
import { errorPayload, execute, safeError } from './execute'
import { apiRoot, mcpPath, operations, queryInput, ServiceError } from './protocol'

const root = apiRoot.slice(0, -1)
const mcp = mcpPath.slice(0, -1)
const trim = (s: string) => (s.endsWith('/') ? s.slice(0, -1) : s)
const limit = 16384
export function isAgentPath(pathname: string) {
  const path = trim(pathname)
  return (
    path === prefix.slice(0, -1) ||
    path.startsWith(prefix) ||
    path === root ||
    path.startsWith(apiRoot) ||
    path === mcp ||
    path === '/mcp' ||
    discoveryPaths.includes(path)
  )
}
async function body(request: Request) {
  if (
    request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
    request.headers.has('content-encoding')
  )
    throw new ServiceError('CONTENT_TYPE', 'Use uncompressed application/json.', 415)
  const tooLarge = () => new ServiceError('BODY_TOO_LARGE', 'Limit requests to 16 KiB.', 413)
  const invalid = () => new ServiceError('INVALID_JSON', 'Expected one valid UTF-8 JSON object.', 400)
  if (Number(request.headers.get('content-length') || 0) > limit) throw tooLarge()
  const reader = request.body?.getReader()
  if (!reader) throw invalid()
  const bytes = new Uint8Array(limit)
  let offset = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.byteLength > limit) {
        void reader.cancel().catch(() => {})
        throw tooLarge()
      }
      bytes.set(value, offset)
      offset += value.byteLength
    }
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)),
    ) as unknown
  } catch (e) {
    if (e instanceof ServiceError) throw e
    throw invalid()
  } finally {
    reader.releaseLock()
  }
}
function reject(code: string, message: string, status: number) {
  return Response.json({ error: { code, message } }, { status })
}
export async function handleAgentRequest(
  request: Request,
  origin = new URL(request.url).origin,
  network?: V3Network,
  options?: V3ServerOptions,
): Promise<Response> {
  const url = new URL(request.url)
  const path = trim(url.pathname)
  const rpc = path === mcp || path === '/mcp'
  const op = operations.find((item) => trim(item.path) === path)
  const op3 = v3Operations.find((item) => trim(item.path) === path)
  const allowed =
    rpc || op3?.method === 'POST' || op?.method === 'POST'
      ? ['POST', 'OPTIONS']
      : path === prefix + 'history' || path === prefix + 'reference'
        ? ['GET', 'OPTIONS']
        : ['GET', 'HEAD', 'OPTIONS']
  const cross = request.headers.get('origin')
  const history = path === prefix + 'history'
  const isStatic =
    op3?.key === 'contract' || discoveryPaths.includes(path) || path === root || op?.key === 'contract'
  const dispatch = async () => {
    if (rpc && cross !== null && cross !== origin)
      return reject('FORBIDDEN', 'Use the canonical MCP origin or a server-side client.', 403)
    if (!isAgentPath(url.pathname)) return reject('NOT_FOUND', 'See /openapi.json.', 404)
    if (!allowed.includes(request.method))
      return reject('METHOD_NOT_ALLOWED', 'Use ' + allowed[0] + '.', 405)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204 })
    if (url.search.length > 1024) return reject('QUERY_TOO_LONG', 'Use a shorter URL.', 414)
    if (request.method === 'POST' && url.search)
      return reject('INVALID_ARGUMENT', 'Use a JSON body only.', 400)
    if (network) assertNetwork(network, origin)
    if (rpc) return handleMcp(request, await body(request), network, options)
    if (path === trim(prefix))
      return Response.json({
        name: 'PredictX',
        version: '3.0.0',
        testnet: true,
        asset: 'pxUSDC',
        evidence: origin + '/evidence/v3.json',
        sdk: origin + '/sdk/v3.mjs',
        chainId: network?.chainId ?? 84538453,
        openapi: origin + '/openapi.json',
        docs: origin + '/en/docs/',
        mcp: origin + '/api/mcp/',
        tools: v3Operations.map(({ name, method, path, description }) => ({
          name,
          method,
          url: origin + path,
          description,
        })),
      })
    if (path === prefix + 'reference')
      return url.search
        ? reject('INVALID_ARGUMENT', 'This reference takes no parameters.', 400)
        : sourceCheck()
    if (history) return historyResponse(request)
    if (op3) {
      const args = op3.method === 'GET' ? v3Query(op3.key, url.searchParams) : await body(request)
      return Response.json(
        await executeV3(
          op3.key,
          args,
          network,
          request.method === 'HEAD' ? { db: options?.db } : options,
        ),
      )
    }
    if (path.startsWith(prefix)) return reject('NOT_FOUND', 'See /api/v3/.', 404)
    if (!op) return discover(path, origin)
    const raw = op.method === 'GET' ? queryInput(op.key, url.searchParams) : await body(request)
    return Response.json(await execute(op.key, raw))
  }
  let response: Response
  try {
    response = await dispatch()
  } catch (e) {
    const error = safeError(e)
    response = rpc
      ? rpcError(null, error.code === 'INVALID_JSON' ? -32700 : -32600, error.message, error.status)
      : Response.json(errorPayload(error), { status: error.status })
  }
  const headers = new Headers(response.headers)
  headers.set('x-content-type-options', 'nosniff')
  headers.set('x-frame-options', 'DENY')
  headers.set('content-security-policy', "default-src 'none'; frame-ancestors 'none'; sandbox")
  headers.set('referrer-policy', 'no-referrer')
  headers.set(
    'cache-control',
    (history || path === prefix + 'reference') && response.status === 200
      ? (headers.get('cache-control') ?? 'no-store')
      : isStatic && response.status === 200
        ? 'public, max-age=300'
        : 'no-store',
  )
  if (response.status === 503) headers.set('retry-after', '10')
  if (response.status === 405) headers.set('allow', allowed.join(', '))
  headers.set('access-control-allow-origin', rpc ? origin : '*')
  headers.set('access-control-allow-methods', allowed.join(', '))
  headers.set(
    'access-control-allow-headers',
    rpc ? 'Content-Type, Accept, MCP-Protocol-Version, MCP-Method, MCP-Name' : 'Content-Type, Accept',
  )
  headers.set('access-control-expose-headers', 'Retry-After, Link')
  headers.set(
    'link',
    '</.well-known/api-catalog>; rel="api-catalog", </openapi.json>; rel="service-desc"',
  )
  return new Response(request.method === 'HEAD' ? null : response.body, {
    headers,
    status: response.status,
  })
}
