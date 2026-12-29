// Node 24, behind a local HTTPS reverse proxy. No Sites SDK or ChatGPT session.
import { DatabaseSync } from 'node:sqlite'
import { lstatSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { brotliCompress, constants, gzip } from 'node:zlib'
import { promisify } from 'node:util'

const zip = promisify(gzip)
const brotli = promisify(brotliCompress)
const compress = (bytes, coding) =>
  coding === 'br'
    ? brotli(bytes, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: 5,
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
        },
      })
    : zip(bytes, { level: 3 })

// An explicit coding overrides '*'. A duplicate or malformed token cannot
// undo a q=0 exclusion. On equal weights prefer br, then gzip. Identity is
// the default fallback except when excluded by identity;q=0 or *;q=0.
function preferences(header = '') {
  const weights = new Map()
  for (const part of header.toLowerCase().split(',')) {
    const [coding, quality, ...extra] = part.split(';').map((v) => v.trim())
    if (!['br', 'gzip', 'identity', '*'].includes(coding)) continue
    const match = quality?.match(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/)
    const q = quality === undefined ? 1 : match && !extra.length ? Number(match[1]) : 0
    weights.set(coding, Math.min(weights.get(coding) ?? 1, q))
  }
  const wildcard = weights.get('*')
  const weight = (name) =>
    weights.get(name) ?? (name === 'identity' ? (wildcard === 0 ? 0 : 0.0001) : (wildcard ?? 0))
  return ['br', 'gzip', 'identity']
    .filter((name) => weight(name) > 0)
    .sort((a, b) => weight(b) - weight(a))
}
// Keep private, personalized or credential-dependent responses outside this
// optimization. Both representations continue to use the Worker cache policy.
function compressible(request, response) {
  if (
    !['GET', 'HEAD'].includes(request.method) ||
    ![200, 304].includes(response.status) ||
    request.headers.has('authorization') ||
    response.headers.has('set-cookie') ||
    response.headers.has('content-encoding') ||
    /\bno-transform\b/i.test(response.headers.get('cache-control') ?? '')
  )
    return false
  const { pathname, searchParams } = new URL(request.url)
  if (pathname === '/api/v4/discover/') {
    if (request.method !== 'GET' || request.headers.has('cookie')) return false
    const action = searchParams.get('action')
    return (
      (action === 'verification' && searchParams.size === 1) ||
      (action === 'operations' &&
        searchParams.size === 2 &&
        /^[0-9a-f]{64}$/.test(searchParams.get('audit') ?? ''))
    )
  }
  return (
    (pathname === '/' || pathname.startsWith('/_next/static/')) &&
    /^(?:text\/(?:html|css|javascript)|application\/javascript)\b/.test(
      response.headers.get('content-type') ?? '',
    )
  )
}

const artifact = (file) => new URL('../dist/' + file, import.meta.url)
const release = JSON.parse(readFileSync(artifact('release.json'), 'utf8'))
function read(file, url = artifact(file)) {
  if (!lstatSync(url).isFile()) throw Error('Unexpected artifact type ' + file)
  const bytes = readFileSync(url)
  if (createHash('sha256').update(bytes).digest('base64') !== release.sha256?.[file])
    throw Error('Release digest mismatch ' + file)
  return bytes.toString('utf8')
}
read('scripts/vps.mjs', new URL(import.meta.url))

export function openStore(filename) {
  const sqlite = new DatabaseSync(filename)
  sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
  sqlite.exec('CREATE TABLE IF NOT EXISTS odds_migrations(tag TEXT PRIMARY KEY, hash TEXT NOT NULL)')
  sqlite.exec('BEGIN IMMEDIATE')
  try {
    const journal = JSON.parse(read('drizzle/meta/_journal.json'))
    if (journal.dialect !== 'sqlite' || !journal.entries?.length) throw Error('Invalid migration journal')
    const expected = new Set()
    for (const [idx, { tag, idx: position }] of journal.entries.entries()) {
      if (idx !== position || !/^\d{4}_[\w-]+$/.test(tag) || expected.has(tag))
        throw Error('Invalid migration')
      expected.add(tag)
      const sql = read('drizzle/' + tag + '.sql')
      const hash = createHash('sha256').update(sql).digest('hex')
      const applied = sqlite.prepare('SELECT hash FROM odds_migrations WHERE tag=?').get(tag)
      if (applied && applied.hash !== hash) throw Error('Modified migration ' + tag)
      if (!applied) {
        sqlite.exec(sql)
        sqlite.prepare('INSERT INTO odds_migrations(tag,hash) VALUES(?,?)').run(tag, hash)
      }
    }
    if (
      sqlite
        .prepare('SELECT tag FROM odds_migrations')
        .all()
        .some((row) => !expected.has(row.tag))
    )
      throw Error('Database migrations exceed this release')
    sqlite.exec('COMMIT')
  } catch (error) {
    sqlite.exec('ROLLBACK')
    sqlite.close()
    throw error
  }

  function prepare(sql, values = []) {
    const statement = sqlite.prepare(sql)
    const execute = () => ({ results: statement.all(...values) })
    return {
      bind: (...args) => prepare(sql, args),
      first: async () => execute().results[0] ?? null,
      all: async () => execute(),
      execute,
    }
  }
  return {
    prepare,
    close: () => sqlite.close(),
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const rows = statements.map((statement) => statement.execute())
        sqlite.exec('COMMIT')
        return rows
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
  }
}

export async function createApp({ origin, filename, mailUrl, mailSecret }) {
  if (!origin || origin !== release.origin || new URL(origin).protocol !== 'https:')
    throw Error('Build again with WALLET_ORIGIN set to the exact public HTTPS origin')
  const pins = read('server/index.js').match(/WALLET_ORIGIN:"https:\/\/[^"]+"/g)
  if (pins?.length !== 1 || pins[0] !== 'WALLET_ORIGIN:' + JSON.stringify(origin))
    throw Error('Compiled origin does not match the release')
  const { default: worker } = await import(artifact('server/index.js'))
  const db = openStore(filename)
  const env = {
    DB: db,
    ODDSFLOCK_MAIL_SECRET: mailSecret,
    ODDSFLOCK_PASSWORD_PEPPER: process.env.ODDSFLOCK_PASSWORD_PEPPER,
    ODDSFLOCK_MAIL_URL: mailUrl,
    ODDSFLOCK_ALERT_CODES: process.env.ODDSFLOCK_ALERT_CODES,
    ODDSFLOCK_MAIL_DAILY_LIMIT: process.env.ODDSFLOCK_MAIL_DAILY_LIMIT,
  }
  const dispatch = (request) =>
    worker.fetch(request, env, {
      waitUntil: (job) => void job.catch(() => console.warn('Background task failed')),
    })
  // Only reuse compression work for identical public bytes *after* the
  // Worker has rechecked its database head. Never cache response headers.
  // Each entry is at most one MB before compression.
  const encodings = new Map()
  function encode(bytes, coding) {
    if (bytes.length > 1000000) return compress(bytes, coding)
    const key = coding + ':' + createHash('sha256').update(bytes).digest('hex')
    const hit = encodings.get(key)
    if (hit) return hit
    if (encodings.size >= 24) encodings.delete(encodings.keys().next().value)
    const pending = compress(bytes, coding)
    encodings.set(key, pending)
    pending.catch(() => {
      if (encodings.get(key) === pending) encodings.delete(key)
    })
    return pending
  }
  const server = createServer(async (req, res) => {
    try {
      if (
        req.headers.host !== new URL(origin).host ||
        !req.url.startsWith('/') ||
        req.url.startsWith('//')
      ) {
        res.writeHead(400).end()
        return
      }
      const headers = new Headers()
      for (const name of [
        'content-type',
        'cookie',
        'origin',
        'sec-fetch-site',
        'x-oddsflock',
        'if-none-match',
        'accept',
        'authorization',
      ]) {
        if (req.headers[name]) headers.set(name, req.headers[name])
      }
      // The reverse proxy must overwrite X-Real-IP, never append user input.
      const peer = req.headers['x-real-ip']
      headers.set('CF-Connecting-IP', isIP(peer || '') ? peer : 'shared')
      const chunks = []
      let total = 0
      for await (const chunk of req) {
        total += chunk.length
        if (total > (req.url === '/api/paper/' ? 4096 : 65536)) {
          res.writeHead(413).end()
          return
        }
        chunks.push(chunk)
      }
      const request = new Request(origin + req.url, {
        method: req.method,
        headers,
        body: total ? Buffer.concat(chunks) : undefined,
      })
      // Worker static validators are strong hashes of unencoded bytes.
      // If-None-Match on GET and HEAD uses weak comparison across codings.
      if (
        ['GET', 'HEAD'].includes(request.method) &&
        request.headers.get('if-none-match')?.startsWith('W/"')
      )
        request.headers.set('if-none-match', request.headers.get('if-none-match').slice(2))
      const response = await dispatch(request)
      const result = Object.fromEntries(response.headers)
      if (response.headers.has('set-cookie')) result['set-cookie'] = response.headers.getSetCookie()
      let bytes = Buffer.from(await response.arrayBuffer())
      if (compressible(request, response)) {
        result.vary = result.vary ? result.vary + ', Accept-Encoding' : 'Accept-Encoding'
        const options = preferences(req.headers['accept-encoding'])
        if (!options.length) {
          res.writeHead(406, { 'Cache-Control': 'no-store', Vary: result.vary }).end()
          return
        }
        // Do not synthesize a compressed body (or length) on HEAD or 304.
        const metadata = request.method === 'HEAD' || response.status === 304
        if (metadata || bytes.length >= 1024 || !options.includes('identity')) {
          for (const coding of options) {
            if (coding === 'identity') break
            if (!metadata) {
              try {
                bytes = await encode(bytes, coding)
              } catch (error) {
                if (coding === options.at(-1)) throw error
                continue
              }
              result['content-encoding'] = coding
            }
            delete result['content-length']
            if (result.etag?.startsWith('"')) result.etag = 'W/' + result.etag
            break
          }
        }
      }
      res.writeHead(response.status, result).end(bytes)
    } catch {
      res.writeHead(500, { 'Cache-Control': 'no-store' }).end()
    }
  })
  server.once('close', () => db.close())
  return { server, dispatch }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  const origin = process.env.WALLET_ORIGIN
  if (
    !process.env.ODDSFLOCK_DB ||
    !process.env.ODDSFLOCK_MAIL_URL ||
    !/^[a-f0-9]{64}$/.test(process.env.ODDSFLOCK_MAIL_SECRET || '')
  )
    throw Error('Missing SQLite path or mail configuration')
  const { server, dispatch } = await createApp({
    origin,
    filename: process.env.ODDSFLOCK_DB,
    mailUrl: process.env.ODDSFLOCK_MAIL_URL,
    mailSecret: process.env.ODDSFLOCK_MAIL_SECRET,
  })
  server.listen(Number(process.env.PORT || 3210), '127.0.0.1', () =>
    console.log('OddsFlock ready', origin),
  )
  let running = false
  async function check() {
    if (running) return
    running = true
    try {
      const response = await dispatch(new Request(origin + '/api/paper-clock/'))
      const pulseId = response.headers.get('x-oddsflock-pulse')
      if (response.status !== 204 || !pulseId) throw Error()
      console.log(JSON.stringify({ event: 'clock_result', at: Date.now(), pulseId, ok: true }))
    } catch {
      console.warn(JSON.stringify({ event: 'clock_result', at: Date.now(), ok: false }))
    } finally {
      running = false
    }
  }
  setInterval(check, 5000).unref()
  void check()
}
