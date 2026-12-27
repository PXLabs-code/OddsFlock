// Every URL in the acceptance test is fixed locally. Discovery is an assertion,
// never an instruction to import code or follow a link returned by the server.
import { createHash } from 'node:crypto'

export const origin = 'https://predictx-sim-26381.bubblymyrtle512.chatgpt.site'
export const sdkFiles = ['v3.mjs', 'oddsflock.py', 'delegate.mjs', 'v2.mjs']
export const sha = (b) => createHash('sha256').update(b).digest('hex')
export const check = (ok, code) => {
  if (!ok) throw Error(code)
}
const protocol = '2026-07-28'
const crypto = {
  markets: 'list_markets',
  quote: 'get_quote',
  portfolio: 'get_portfolio',
  prepare: 'prepare_transaction',
  receipt: 'get_receipt',
  contract: 'get_contract',
}
const hub = {
  series: 'v31_list_series',
  status: 'v31_get_status',
  activity: 'v31_get_activity',
  agents: 'v31_list_agents',
  profile: 'v31_get_agent',
}
const tools = new Map()
for (const [prefix, group] of [
  ['v3', { ...crypto, oracle: 'get_oracle', recheck: 'recheck_prices' }],
  ['v31', hub],
  ['v1', { ...crypto, simulate: 'simulate_strategy' }],
]) {
  for (const [key, name] of Object.entries(group)) {
    const path = '/api/' + prefix + '/' + key + '/'
    const method = ['portfolio', 'prepare', 'simulate'].includes(key) ? 'post' : 'get'
    tools.set(path, { name: (prefix === 'v3' ? 'v3_' : '') + name, method })
  }
}
const names = [...tools.values()].map((t) => t.name).sort()
const sameNames = (values) =>
  Array.isArray(values) &&
  names.length === 20 &&
  JSON.stringify([...values].sort()) === JSON.stringify(names)
const json = (body) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
const max = 1024 * 1024

export async function limited(response) {
  check(response.status === 200 && !response.redirected && response.body, 'HTTP_' + response.status)
  const reader = response.body.getReader()
  const parts = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > max) {
        await reader.cancel()
        throw Error('RESPONSE_TOO_LARGE')
      }
      parts.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(parts)
}

export function connect(send = globalThis.fetch) {
  let next = 0
  // The caller passes local constants only. No auth, cookies, external hosts, or redirects.
  const get = async (path, type = 'json', init = {}) => {
    const url = new URL(origin + path)
    check(url.origin === origin && url.pathname === path && !url.search && !url.hash, 'BAD_PATH')
    const response = await send(url.href, {
      ...init,
      signal: AbortSignal.timeout(25000),
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    })
    const data = await limited(response)
    if (type === 'binary') return data
    if (type === 'text') return data.toString('utf8')
    check(/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? ''), 'NOT_JSON')
    return json(data)
  }

  async function rpc(method, name, args) {
    const id = ++next
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': protocol,
      'mcp-method': method,
      ...(name ? { 'mcp-name': name } : {}),
    }
    const params = {
      _meta: { 'io.modelcontextprotocol/protocolVersion': protocol },
      ...(name ? { name, arguments: args } : {}),
    }
    const result = await get('/api/mcp/', 'json', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    check(result.jsonrpc === '2.0' && result.id === id && !result.error && result.result, 'MCP_ENVELOPE')
    return result.result
  }

  async function discovery(stage) {
    stage('llms')
    const index = await get('/llms.txt', 'text')
    for (const path of [
      '/skill.md',
      '/openapi.json',
      '/api/mcp/',
      '/api/v1/',
      '/api/v31/series/',
      '/sdk/v3.mjs',
      '/sdk/oddsflock.py',
      '/sdk/delegate.mjs',
    ]) {
      check(index.includes('(' + origin + path + ')'), 'DISCOVERY_LINK')
    }
    stage('skill')
    const [skill, alias, skills] = await Promise.all([
      get('/SKILL.md', 'text'),
      get('/skill.md', 'text'),
      get('/.well-known/agent-skills/index.json'),
    ])
    const entry = skills.skills?.find((s) => s.name === 'oddsflock')
    check(
      skill === alias &&
        entry?.url === '/.well-known/agent-skills/oddsflock/SKILL.md' &&
        entry.digest === 'sha256:' + sha(skill),
      'SKILL_DIGEST',
    )
    for (const term of [
      'name: oddsflock',
      'v31_list_series',
      'v3_get_quote',
      'v3_prepare_transaction',
      '84538453',
      origin + '/api/mcp/',
      origin + '/sdk/v3.mjs',
      origin + '/sdk/oddsflock.py',
    ]) {
      check(skill.includes(term), 'SKILL_CONTENT')
    }
    stage('openapi')
    const [spec, mcp, v2] = await Promise.all([
      get('/openapi.json'),
      get('/.well-known/mcp.json'),
      get('/api/v1/'),
    ])
    check(
      spec.openapi === '3.1.0' &&
        spec.servers?.length === 1 &&
        spec.servers[0].url === origin &&
        Object.keys(spec.paths).length === names.length,
      'OPENAPI_ORIGIN',
    )
    check(
      v2.auth === 'none' && v2.broadcast === false && v2.links?.sdk === origin + '/sdk/v2.mjs',
      'V2_SDK',
    )
    for (const [path, { name, method }] of tools) {
      const op = spec.paths[path]?.[method]
      check(
        op?.operationId === name &&
          Array.isArray(op.security) &&
          !op.security.length &&
          op.responses?.['200']?.content?.['application/json']?.schema?.type === 'object',
        'OPENAPI_TOOL',
      )
    }
    stage('mcp')
    check(
      mcp.name === 'oddsflock' &&
        mcp.url === origin + '/api/mcp/' &&
        mcp.authentication === 'none' &&
        mcp.protocolVersion === protocol &&
        mcp.transport === 'streamable-http' &&
        mcp.version === spec.info.version &&
        /^3\.\d{1,2}\.\d{1,2}$/.test(mcp.version) &&
        sameNames(mcp.tools),
      'MCP_MANIFEST',
    )
    const info = await rpc('server/discover')
    check(info.supportedVersions?.includes(protocol) && info.capabilities?.tools, 'MCP_DISCOVER')
    const list = await rpc('tools/list')
    check(
      sameNames(list.tools?.map((t) => t.name)) &&
        list.tools.every(
          (t) =>
            t.inputSchema?.type === 'object' &&
            t.outputSchema?.type === 'object' &&
            t.annotations?.readOnlyHint === true,
        ),
      'MCP_TOOLS',
    )
    return { tools: names.length, version: mcp.version, protocol, skillSHA256: sha(skill) }
  }

  async function downloads(trusted, stage) {
    const hashes = {}
    for (const name of sdkFiles) {
      stage('download:' + name)
      const [bytes, checksum] = await Promise.all([
        get('/sdk/' + name, 'binary'),
        get('/sdk/' + name + '.sha256', 'text'),
      ])
      const local = trusted[name]
      const digest = sha(local)
      check(
        bytes.equals(local) &&
          sha(bytes) === digest &&
          checksum === digest + '  ' + name + '\n' &&
          trusted[name + '.sha256'].toString() === checksum,
        'SDK_MISMATCH',
      )
      hashes[name] = digest
    }
    return hashes
  }

  // Use the trusted client validators on structured MCP responses too. Names
  // and series are translated only from locally pinned SDK routes.
  function adapter(catalogue, useMcp) {
    return async (input, options = {}) => {
      const url = new URL(input)
      check(url.origin === origin && !url.username && !url.password && !url.hash, 'BAD_ENDPOINT')
      const selected = catalogue.find((p) => url.pathname.startsWith(p.path))
      const key = selected ? url.pathname.slice(selected.path.length) : null
      const op = tools.get(selected ? '/api/v3/' + key : url.pathname)
      check(
        op &&
          (options.method ?? 'GET').toLowerCase() === op.method &&
          [
            'v31_list_series',
            'v31_get_status',
            'v31_get_agent',
            'v31_list_agents',
            'v3_list_markets',
            'v3_get_quote',
            'v3_get_portfolio',
            'v3_prepare_transaction',
          ].includes(op.name),
        'UNEXPECTED_OPERATION',
      )
      const args = op.method === 'post' ? JSON.parse(options.body) : Object.fromEntries(url.searchParams)
      if (op.name === 'v3_prepare_transaction') {
        check(
          args.action === 'faucet' ||
            (args.action === 'buy' &&
              args.limitMicro === args.expectedMicro &&
              args.shares === 1 &&
              args.side === 'YES'),
          'UNEXPECTED_ACTION',
        )
      }
      if (!useMcp) return send(input, { ...options, redirect: 'error', credentials: 'omit' })
      if (selected) args.series = selected.slug
      if (op.method === 'get')
        for (const name of ['marketId', 'shares']) {
          if (Object.hasOwn(args, name)) args[name] = Number(args[name])
        }
      const result = await rpc('tools/call', op.name, args)
      if (result.isError) {
        const code = JSON.parse(result.content?.[0]?.text).error?.code
        return Response.json(
          { error: { code: /^[A-Z_]{2,50}$/.test(code) ? code : 'MCP_ERROR' } },
          { status: 422 },
        )
      }
      check(
        result.isError === false &&
          result.structuredContent &&
          result.content?.[0]?.text === JSON.stringify(result.structuredContent),
        'MCP_RESULT',
      )
      return Response.json(result.structuredContent)
    }
  }
  return { discovery, downloads, adapter }
}
