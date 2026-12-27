// A production build is shared, but each suite has a fresh process, cookie
// scope and in-memory SQLite limiter. No published origin or wallet profile.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const next = require.resolve('next/dist/bin/next')
const playwright = require.resolve('@playwright/test/cli')
const host = '127.0.0.1'
const projects = ['desktop', 'mobile', 'iPhone', 'iPad', 'Firefox']
const suites = [
  'signin',
  'wallet-review',
  'wallet-failures',
  'wallet-interruptions',
  'wallet-safety',
  'wallet-session-sync',
  'wallet-readonly',
  'wallet-recovery',
]
const options = process.argv.slice(2)
for (const arg of options)
  if (![...projects.map((p) => '--project=' + p), ...suites.map((s) => '--spec=' + s)].includes(arg))
    throw Error('Use a known --project=<name> or --spec=<suite>. URLs are never accepted.')
const selected = (key, value) =>
  !options.some((arg) => arg.startsWith(key)) || options.includes(key + value)

const build = (await readFile('.next/BUILD_ID', 'utf8').catch(() => '')).trim()
if (!build || !/^[A-Za-z0-9_-]+$/.test(build)) throw Error('Run npm run build before browser acceptance.')
console.log('Production build', build, options.length ? '(partial run)' : '(full local wallet matrix)')

// Do not report a green matrix if the expected cases changed halfway through.
async function fingerprint() {
  const hash = createHash('sha256')
  for (const file of [
    'playwright.config.ts',
    'scripts/wallet-regression.mjs',
    'scripts/wallet-reporter.mjs',
    'tests/wallet-fixture.ts',
    'tests/wallet-failure-fixture.ts',
    ...suites.map((suite) => 'tests/' + suite + '.spec.ts'),
  ]) {
    hash
      .update(file + '\0')
      .update((await readFile(file, 'utf8')).replaceAll('\r\n', '\n'))
      .update('\0')
  }
  return hash.digest('hex')
}
const cases = await fingerprint()
console.log('Wallet tests SHA256', cases)

const children = new Set()
function run(args, env, stdio = 'ignore') {
  const child = spawn(process.execPath, args, { env, stdio, windowsHide: true })
  children.add(child)
  child.once('exit', () => children.delete(child))
  return child
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    for (const child of children) child.kill()
    process.exit(1)
  })

async function instance(readOnly) {
  const temporary = createServer().listen(0, host)
  await once(temporary, 'listening')
  const port = temporary.address().port
  await new Promise((resolve, reject) => temporary.close((error) => (error ? reject(error) : resolve())))
  const url = 'http://' + host + ':' + port + '/'
  const server = run([next, 'start', '--hostname', host, '--port', String(port)], {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: '1',
    WALLET_READ_ONLY: readOnly ? '1' : '0',
  })
  for (let i = 0; i < 120 && server.exitCode === null; i++) {
    await delay(150)
    try {
      const response = await fetch(url + 'api/wallet/', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(2000),
        headers: { Origin: new URL(url).origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'session' }),
      })
      const data = await response.json()
      if (response.ok && data.session === null && (data.readOnly === true) === readOnly)
        return { server, url }
    } catch {
      // Next has not bound its port yet. Never replay a challenge or a proof.
    }
  }
  server.kill()
  throw Error('Isolated Next production server or wallet policy unavailable.')
}

let failures = 0
let runs = 0
for (const project of projects.filter((p) => selected('--project=', p))) {
  for (const suite of suites.filter((s) => selected('--spec=', s))) {
    console.log(project, suite)
    const { server, url } = await instance(suite === 'wallet-readonly')
    try {
      const browser = run(
        [
          playwright,
          'test',
          'tests/' + suite + '.spec.ts',
          '--project=' + project,
          '--workers=1',
          '--retries=0',
          '--trace=off',
          '--reporter=./scripts/wallet-reporter.mjs',
          '--output=.px-lab/wallet-tests/' + project + '/' + suite,
        ],
        {
          ...process.env,
          PX_URL: url,
          PX_ALL_BROWSERS: '1',
          PX_CROSS_TAB: '1',
          PLAYWRIGHT_NO_COPY_PROMPT: '1',
          NEXT_TELEMETRY_DISABLED: '1',
        },
        'inherit',
      )
      const [code] = await once(browser, 'exit')
      runs++
      if (code !== 0 || server.exitCode !== null) failures++
    } finally {
      if (server.exitCode === null && !server.signalCode) {
        const exited = once(server, 'exit')
        server.kill()
        await exited
      }
    }
  }
}
if (cases !== (await fingerprint())) throw Error('Test files changed during acceptance.')
if (build !== (await readFile('.next/BUILD_ID', 'utf8')).trim())
  throw Error('Build changed during acceptance.')
console.log('Local wallet suites', runs, 'failed suites', failures)
if (!runs || failures) process.exitCode = 1
