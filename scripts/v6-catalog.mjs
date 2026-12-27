// Example consumer for the loopback-only data service. There is no
// configurable external URL, redirect following, identity or credential.
import { get } from 'node:http'
import { catalogPageMatches } from '../src/v6/schema.mjs'
import { pathToFileURL } from 'node:url'

function readPage(port, path) {
  return new Promise((resolve, reject) => {
    const request = get(
      {
        hostname: '127.0.0.1',
        port,
        path,
        agent: false,
        headers: { 'X-OddsFlock-Lab': '1', Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      },
      (response) => {
        if (
          response.statusCode !== 200 ||
          response.headers['content-type']?.split(';')[0] !== 'application/json'
        ) {
          response.resume()
          reject(Error(response.statusCode === 409 ? 'CATALOG_CHANGED' : 'READ_FAILED'))
          return
        }
        const data = []
        let size = 0
        response.on('error', reject)
        response.on('data', (chunk) => {
          size += chunk.length
          if (size > 2 * 1024 * 1024) {
            response.destroy(Error('SIZE_LIMIT'))
            return
          }
          data.push(chunk)
        })
        response.on('end', () => {
          try {
            const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(data))
            resolve(JSON.parse(raw).page)
          } catch {
            reject(Error('READ_FAILED'))
          }
        })
      },
    )
    request.on('error', reject)
  })
}

export async function exportCatalog(dataset = 'catalog', port = '3100', agentId) {
  if (
    !['catalog', 'developers', 'releases'].includes(dataset) ||
    typeof port !== 'string' ||
    !/^[1-9][0-9]{0,4}$/.test(port) ||
    Number(port) > 65535 ||
    (dataset === 'releases'
      ? typeof agentId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(agentId)
      : agentId !== undefined)
  )
    throw Error('INVALID_ARGUMENTS')
  const query = new URLSearchParams({ data: dataset, limit: '50' })
  if (agentId) query.set('agent', agentId)
  const seen = new Set()
  const rowKeys = new Set()
  const rows = []
  let first
  for (let i = 0; i < 200; i++) {
    const page = await readPage(Number(port), '/api/v4/?' + query)
    if (!catalogPageMatches(page, dataset, agentId, 50)) throw Error('READ_FAILED')
    if (!first) first = page
    if (page.revision !== first.revision) throw Error('CATALOG_CHANGED')
    for (const row of page.rows) {
      const key = dataset === 'catalog' ? row.id : dataset === 'developers' ? row.handle : row.version
      if (rowKeys.has(key)) throw Error('READ_FAILED')
      if (dataset === 'releases' && rows.length && key !== rows.at(-1).version - 1)
        throw Error('READ_FAILED')
      rowKeys.add(key)
      rows.push(row)
    }
    if (page.next === null)
      return {
        schema: first.schema,
        dataset,
        local: true,
        asOf: first.asOf,
        revision: first.revision,
        rows,
      }
    if (
      typeof page.next !== 'string' ||
      !/^[a-z0-9-]{1,64}$/.test(page.next) ||
      page.rows.length === 0 ||
      seen.has(page.next)
    )
      throw Error('READ_FAILED')
    seen.add(page.next)
    query.set('after', page.next)
    query.set('revision', first.revision)
  }
  throw Error('PAGE_LIMIT')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const run = args.length > 3 ? Promise.reject(Error('INVALID_ARGUMENTS')) : exportCatalog(...args)
  run
    .then((result) => {
      console.log(JSON.stringify(result, null, 2))
    })
    .catch((error) => {
      const known = ['INVALID_ARGUMENTS', 'READ_FAILED', 'SIZE_LIMIT', 'PAGE_LIMIT', 'CATALOG_CHANGED']
      console.error(known.includes(error.message) ? error.message : 'Local data service unavailable')
      process.exitCode = 1
    })
}
