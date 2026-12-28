// Node 24, behind a local HTTPS reverse proxy. No Sites SDK or ChatGPT session.
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const artifact = (file) => new URL('../dist/' + file, import.meta.url)
const read = (file) => readFileSync(artifact(file), 'utf8')
const release = JSON.parse(read('release.json'))

export function openStore(filename) {
  const sqlite = new DatabaseSync(filename)
  sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
  sqlite.exec('CREATE TABLE IF NOT EXISTS odds_migrations(tag TEXT PRIMARY KEY, hash TEXT NOT NULL)')
  sqlite.exec('BEGIN IMMEDIATE')
  try {
    for (const { tag } of JSON.parse(read('drizzle/meta/_journal.json')).entries) {
      const sql = read('drizzle/' + tag + '.sql')
      const hash = createHash('sha256').update(sql).digest('hex')
      const applied = sqlite.prepare('SELECT hash FROM odds_migrations WHERE tag=?').get(tag)
      if (applied && applied.hash !== hash) throw Error('Modified migration ' + tag)
      if (!applied) {
        sqlite.exec(sql)
        sqlite.prepare('INSERT INTO odds_migrations(tag,hash) VALUES(?,?)').run(tag, hash)
      }
    }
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
  const { default: worker } = await import(artifact('server/index.js'))
  const db = openStore(filename)
  const env = {
    DB: db,
    WALLET_READ_ONLY: '1',
    ODDSFLOCK_MAIL_SECRET: mailSecret,
    ODDSFLOCK_MAIL_URL: mailUrl,
  }
  const dispatch = (request) =>
    worker.fetch(request, env, {
      waitUntil: (job) => void job.catch(() => console.warn('Background task failed')),
    })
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
      const response = await dispatch(request)
      const result = Object.fromEntries(response.headers)
      if (response.headers.has('set-cookie')) result['set-cookie'] = response.headers.getSetCookie()
      const bytes = Buffer.from(await response.arrayBuffer())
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
      if (!(await dispatch(new Request(origin + '/api/paper-clock/'))).ok) throw Error()
    } catch {
      console.warn('Scheduled check failed')
    } finally {
      running = false
    }
  }
  setInterval(check, 60000).unref()
  void check()
}
