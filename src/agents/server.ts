import { type V3Network, assertNetwork } from '../v3/config'
import { type V3ServerOptions } from '../v3/evidence'
import { sourceCheck } from '../v3/source-check'
import { historyResponse } from '../v3/history'
import { countHttp, type Channel } from '../v31/directory/activity'
import { forecastGuidePath, forecastSchemaPath } from '../v31/directory/guide'
import { forecastPath } from '../v31/directory/sign'
import { publishForecast } from '../v31/directory/publish'
import { hub, routedV3 } from '../v31/hub'
import { hubRoot, hubOps, hubParams } from '../v31/protocol'
import { seriesBySlug } from '../v31/series/registry'
import { v3Operations, v3Query, prefix } from '../v3/protocol'
import { discover, discoveryPaths } from './discovery'
import { handleMcp, rpcError } from './mcp'
import { errorPayload, execute, readDelay, safeError } from './execute'
import { apiRoot, mcpPath, operations, queryInput, ServiceError, version } from './protocol'

const root = apiRoot.slice(0, -1)
const mcp = mcpPath.slice(0, -1)
const trim = (s: string) => (s.endsWith('/') ? s.slice(0, -1) : s)
const limit = 16384
export function isAgentPath(pathname: string) {
  const path = trim(pathname)
  return (
    path === trim(hubRoot) ||
    path.startsWith(hubRoot) ||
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
  transport?: { peer?: string; defer?: (task: Promise<void>) => void; readOnly?: boolean },
): Promise<Response> {
  const start = Date.now()
  const url = new URL(request.url)
  const path = trim(url.pathname)
  const rpc = path === mcp || path === '/mcp'
  const op = operations.find((item) => trim(item.path) === path)
  const scope = /^\/api\/v31\/series\/([a-z][a-z0-9-]{1,31})\/([a-z]+)$/.exec(path)
  const op3 = v3Operations.find((item) => (scope ? item.key === scope[2] : trim(item.path) === path))
  const ext = hubOps.find((o) => trim(o.path) === path)
  const signing = path === trim(forecastPath)
  const allowed =
    signing || rpc || op3?.method === 'POST' || op?.method === 'POST'
      ? ['POST', 'OPTIONS']
      : path === prefix + 'history' || path === prefix + 'reference'
        ? ['GET', 'OPTIONS']
        : ['GET', 'HEAD', 'OPTIONS']
  const cross = request.headers.get('origin')
  const history = path === prefix + 'history'
  const isStatic =
    op3?.key === 'contract' || discoveryPaths.includes(path) || path === root || op?.key === 'contract'
  const dispatch = async () => {
    if ((rpc || signing) && cross !== null && cross !== origin)
      return reject('FORBIDDEN', 'Use the canonical origin or a server-side client.', 403)
    if (!isAgentPath(url.pathname)) return reject('NOT_FOUND', 'See /openapi.json.', 404)
    if (!allowed.includes(request.method))
      return reject('METHOD_NOT_ALLOWED', 'Use ' + allowed[0] + '.', 405)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204 })
    if (url.search.length > 1024) return reject('QUERY_TOO_LONG', 'Use a shorter URL.', 414)
    if (request.method === 'POST' && url.search)
      return reject('INVALID_ARGUMENT', 'Use a JSON body only.', 400)
    if (signing) {
      if (transport?.readOnly)
        return reject('WALLET_READ_ONLY', 'Wallet operations and publication are paused.', 403)
      if (
        network ||
        (url.origin !== origin && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin))
      )
        return reject('FORBIDDEN', 'Invalid forecast origin.', 403)
      return Response.json(
        await publishForecast(await body(request), origin, transport?.peer ?? 'shared', options?.db),
      )
    }
    if (network) assertNetwork(network, origin)
    if (rpc) return handleMcp(request, await body(request), network, options)
    if (path === trim(hubRoot)) {
      if (url.search) return reject('INVALID_ARGUMENT', 'The directory takes no arguments.', 400)
      return Response.json({
        name: 'OddsFlock',
        version,
        testnet: true,
        chainId: 84538453,
        signing: 'external-only',
        broadcast: false,
        tools: hubOps.map((o) => ({ name: o.name, url: origin + o.path, description: o.description })),
        v3: origin + prefix,
        openapi: origin + '/openapi.json',
        mcp: origin + mcpPath,
        docs: origin + '/docs/',
        python: origin + '/sdk/oddsflock.py',
        evidence: origin + '/evidence/v31.json',
        delegate: origin + '/sdk/delegate.mjs',
        publicForecast: {
          readOnly: !!transport?.readOnly,
          url: origin + forecastPath,
          guide: origin + forecastGuidePath,
          openapi: origin + forecastSchemaPath,
          method: 'POST',
          type: 'EIP-712 PublicForecast',
          purpose:
            'Explicit publication of an immutable probability. No wallet login, trading authority, order or transaction signature is accepted.',
        },
      })
    }
    if (ext) return Response.json(await hub(ext.key, hubParams(url.searchParams), options, network))
    if (path === trim(prefix))
      return Response.json({
        name: 'OddsFlock',
        version,
        directory: origin + hubRoot,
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
      const scoped = scope ? seriesBySlug(scope[1]) : undefined
      if (scope && (!scoped || network)) return reject('UNSUPPORTED_DEPLOYMENT', 'Unknown series.', 404)
      return Response.json(
        await routedV3(
          op3.key,
          args,
          scoped?.net ?? network,
          request.method === 'HEAD' ? { db: options?.db } : options,
        ),
      )
    }
    if (path.startsWith(hubRoot)) return reject('NOT_FOUND', 'See /api/v31/.', 404)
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
  const channel: Channel | null = rpc
    ? 'mcp'
    : op3
      ? 'v3'
      : ext?.key === 'activity'
        ? null
        : ext || signing
          ? 'directory'
          : op
            ? 'legacy'
            : null
  if (options?.db && channel && ['GET', 'POST'].includes(request.method)) {
    const counting = countHttp(options.db, channel, response.status, start).catch(() => {})
    if (transport?.defer) transport.defer(counting)
    else await counting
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
  const delay = readDelay(response.status)
  if (delay !== undefined) headers.set('retry-after', String(delay))
  if (response.status === 405) headers.set('allow', allowed.join(', '))
  headers.set('access-control-allow-origin', rpc || signing ? origin : '*')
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
