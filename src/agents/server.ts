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
): Promise<Response> {
  const url = new URL(request.url)
  const path = trim(url.pathname)
  const rpc = path === mcp || path === '/mcp'
  const op = operations.find((item) => trim(item.path) === path)
  const allowed = rpc || op?.method === 'POST' ? ['POST', 'OPTIONS'] : ['GET', 'HEAD', 'OPTIONS']
  const cross = request.headers.get('origin')
  const isStatic = discoveryPaths.includes(path) || path === root || op?.key === 'contract'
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
    if (rpc) return handleMcp(request, await body(request))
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
  headers.set('cache-control', isStatic && response.status === 200 ? 'public, max-age=300' : 'no-store')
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
