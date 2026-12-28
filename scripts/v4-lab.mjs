// Dedicated entry point for the local directory. The normal Next build also
// contains V3, but the V4 server does not serve its markets, SDKs or wallet.
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const [mode, port = '3100', ...extra] = process.argv.slice(2)
if (
  !['dev', 'start', 'test'].includes(mode) ||
  !/^[1-9]\d{3,4}$/.test(port) ||
  Number(port) < 1024 ||
  Number(port) > 65535 ||
  extra.length
)
  throw new Error('Expected dev, start or test and an optional unprivileged port (1024–65535).')

const dev = mode === 'dev'
const hostname = '127.0.0.1'
const base = process.env.NEXT_PUBLIC_BASE_PATH || ''
if (base && !/^(\/[a-zA-Z0-9_-]+)+$/.test(base)) throw Error('Invalid NEXT_PUBLIC_BASE_PATH')
Object.assign(process.env, {
  ODDSFLOCK_LAB: '1',
  WALLET_READ_ONLY: '1',
  NEXT_TELEMETRY_DISABLED: '1',
  NODE_ENV: dev ? 'development' : 'production',
})
if (mode === 'test') {
  // The browser suite must not reuse a developer's file, public data or identities.
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-v4-'))
  process.env.ODDSFLOCK_LAB_DB = join(dir, 'registry.sqlite')
  process.env.ODDSFLOCK_EVIDENCE_DB = join(dir, 'evidence.sqlite')
  process.env.ODDSFLOCK_PAPER_DB = join(dir, 'paper.sqlite')
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
  await import('../tests/v4/e2e-source.mjs')
}

const { default: next } = await import('next')
const app = next({ dev, webpack: true, hostname, port: Number(port) })
const handle = app.getRequestHandler()
await app.prepare()
const hosts = new Set([hostname + ':' + port, 'localhost:' + port])
const server = createServer((req, res) => {
  if (!hosts.has(req.headers.host)) return res.writeHead(403).end()
  const path = req.url.split('?')[0]
  const read = req.method === 'GET' || req.method === 'HEAD'
  if (
    read &&
    (path === base + '/' || path === base + '/v4' || path === base + '/en/' || path === base + '/en')
  ) {
    return res
      .writeHead(307, {
        Location: base + '/v4/' + (path.startsWith(base + '/en') ? '?lang=en' : ''),
        'Cache-Control': 'no-store',
      })
      .end()
  }
  const staticFile =
    path === base + '/mark.svg' ||
    (path.startsWith(base + '/_next/static/') && !path.includes('..') && !path.includes('\\'))
  if (
    path === base + '/api/v4/discover/' ||
    path === base + '/api/v4/' ||
    (read && (path === base + '/v4/' || staticFile))
  ) {
    return handle(req, res)
  }
  res.writeHead(404, { 'Cache-Control': 'no-store' }).end()
})
server.listen(Number(port), hostname, () => {
  console.log('OddsFlock · Polymarket  http://' + hostname + ':' + port + base + '/v4/')
})
async function close() {
  server.close()
  await app.close()
  server.closeAllConnections()
  process.exit(0)
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, close)
