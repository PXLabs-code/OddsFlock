// Only the public Next export and the wallet and agent handlers are bundled.
// Never copy the project tree or .env files.
import { releaseInputs } from './release-inputs.mjs'
import { build } from 'esbuild'
import { verifySdk } from './build-sdk.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, readdir, rename, lstat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, posix, sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import assert from 'node:assert/strict'

const { basename, dirname, extname } = posix
const root = fileURLToPath(new URL('../', import.meta.url))
const input = join(root, 'out')
const output = join(root, 'dist')
const origin = new URL(process.env.WALLET_ORIGIN || 'https://oddsflock.invalid')
assert.equal(origin.protocol, 'https:')
assert.equal(
  origin.origin,
  process.env.WALLET_ORIGIN || 'https://oddsflock.invalid',
  'WALLET_ORIGIN must be an exact HTTPS origin, without a slash',
)
assert(!origin.username && !origin.password)
assert(!process.env.NEXT_PUBLIC_BASE_PATH, 'Worker requires a root deployment')
assert(
  !process.env.NEXT_PUBLIC_SUPABASE_URL && !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  'The wallet-only Worker does not use Supabase. Remove Supabase settings before building.',
)
if (!process.env.WALLET_ORIGIN)
  console.warn('Local build only: public sign-in disabled. Set WALLET_ORIGIN for deployment.')
const hash = (data) => createHash('sha256').update(data).digest('base64')
const types = {
  '.py': 'text/plain; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.sha256': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
}

// The CSP permits self-hosted scripts. Only ship Next's generated assets,
// the ETH pages and their RSC payloads, the brand mark and local fonts.
const routes = [
  '.',
  'markets',
  'en',
  'docs',
  'en/docs',
  'agents',
  'en/agents',
  'delegate',
  'en/delegate',
  'status',
  'en/status',
  'positions',
  'en/positions',
  'verify',
  'en/verify',
  'eth',
  'en/eth',
  'portfolio',
  'web3',
  'web3/receipts',
]
const pages = new Set([...routes, '404', '_not-found'])
// Next 16.5 exports nested segment files with native separators on Windows.
// Map only the exact known page/segment pairs to the browser's flat filenames.
const windowsSegments = new Map(
  [...pages]
    .filter((page) => page !== '.' && page !== '404')
    .map((page) => [
      page + '/__next.' + page + '/__PAGE__.txt',
      page + '/__next.' + page.replaceAll('/', '.') + '.__PAGE__.txt',
    ]),
)
function isPublicAsset(path) {
  if (path.split('/').some((p) => p.startsWith('.'))) return false
  if (/^sdk\/(?:(?:v[23]|delegate)\.mjs|oddsflock\.py)(?:\.sha256)?$/.test(path)) return true
  if (path === '404.html' || path === 'mark.svg') return true
  const file = basename(path)
  const dir = dirname(path)
  if (pages.has(dir))
    return file === 'index.html' || file === 'index.txt' || /^__next\.[\w.-]+\.txt$/.test(file)
  if (dir === 'fonts' || dir === '_next/static/media') return /^[\w-][\w.-]*\.woff2$/.test(file)
  if (dir === '_next/static/css') return /^[0-9a-f]{8,}\.css$/.test(file)
  const app = '_next/static/chunks/app/'
  if (dir.startsWith(app) && !pages.has(dir.slice(app.length)) && dir !== app + '_global-error')
    return false
  if (path.startsWith('_next/static/chunks/')) return /^(?:[\w-][\w.-]*[.-])?[0-9a-f]{8,}\.js$/.test(file)
  return /^_next\/static\/[\w-]+\/_(?:build|ssg)Manifest\.js$/.test(path)
}

// A hash authenticates bytes after export. Before granting it, accept only
// Next's static Flight bootstrap and JSON data, never arbitrary inline code.
function checkInline(attributes, text, path) {
  if (text === '(self.__next_f=self.__next_f||[]).push([0])') return
  const error = 'Unexpected inline script in ' + path
  const data = /\btype="application\/(?:ld\+)?json"/i.test(attributes)
  const prefix = 'self.__next_f.push('
  if (!data) assert(text.startsWith(prefix) && text.endsWith(')'), error)
  let value
  try {
    value = JSON.parse(data ? text : text.slice(prefix.length, -1))
  } catch {
    assert.fail(error)
  }
  if (!data)
    assert(
      Array.isArray(value) &&
        value.length === 2 &&
        [1, 3].includes(value[0]) &&
        typeof value[1] === 'string',
      error,
    )
}

const assets = Object.create(null)
assert((await lstat(input)).isDirectory(), 'Expected a real Next export directory')
// Asset URLs and the allowlist are POSIX paths, including on Windows.
const paths = (await readdir(input, { recursive: true })).map((p) => p.split(sep).join('/')).sort()
for (const relative of paths) {
  const file = join(input, relative)
  const info = await lstat(file)
  if (info.isDirectory()) continue
  const path = (sep === '\\' && windowsSegments.get(relative)) || relative
  assert(!Object.hasOwn(assets, '/' + path), 'Duplicate asset path: ' + path)
  assert(info.isFile() && isPublicAsset(path), 'Unexpected public file: ' + path)
  const type = types[extname(path)]
  assert(type, 'Unknown public file type: ' + path)
  // English entry points must have the right document language before hydration too.
  const source = await readFile(file)
  const raw =
    path.startsWith('en/') && path.endsWith('.html')
      ? Buffer.from(source.toString('utf8').replace('<html lang="zh-CN"', '<html lang="en"'))
      : source
  const binary = !type.startsWith('text/') && type !== 'image/svg+xml'
  const data = raw.toString(binary ? 'base64' : 'utf8')
  const entry = { binary, type, data, etag: '"' + hash(raw) + '"' }
  if (type.startsWith('text/html')) {
    // Authorize exactly the bootstrap scripts in this exported document.
    const scripts = new Set()
    for (const match of data.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc\s*=/i.test(match[1])) {
        const src = match[1].match(/\bsrc="([^"]+)"/i)?.[1]
        assert(
          src?.startsWith('/_next/static/chunks/') && paths.includes(src.slice(1)),
          'Missing or external script in ' + path,
        )
        continue
      }
      if (!match[2]) continue
      checkInline(match[1], match[2], path)
      scripts.add("'sha256-" + hash(match[2].replaceAll('\r\n', '\n')) + "'")
    }
    entry.scripts = [...scripts].join(' ')
  }
  assets['/' + path] = entry
}
for (const route of [
  '/404.html',
  '/mark.svg',
  ...routes.map((dir) => posix.join('/', dir, 'index.html')),
])
  assert(assets[route], route + ' missing')
await verifySdk(join(input, 'sdk'))
// Contracts and networks may change between a local build and packaging.
// Freeze these inputs before esbuild reads them so an older release cannot
// be packaged using new deployment coordinates.
const sha256 = {}
for (const path of await releaseInputs(root)) {
  const source = join(root, path)
  assert((await lstat(source)).isFile(), 'Expected a regular release input: ' + path)
  sha256[path] = hash(await readFile(source))
}
const code = await build({
  entryPoints: [join(root, 'worker/index.ts')],
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  bundle: true,
  treeShaking: true,
  minify: true,
  legalComments: 'none',
  sourcemap: false,
  metafile: true,
  define: { PUBLIC_ORIGIN: JSON.stringify(origin.origin), 'process.env.NODE_ENV': '"production"' },
  banner: { js: 'const ASSETS=' + JSON.stringify(assets) + ';' },
})
assert.equal(code.outputFiles.length, 1)
assert.equal(Object.values(code.metafile.outputs)[0].imports.length, 0)
const bundle = code.outputFiles[0].contents
const gzip = gzipSync(bundle).length
assert(gzip < 3 * 1024 * 1024, 'Worker exceeds 3 MiB compressed')
const files = new Map([['server/index.js', bundle]])
for (const dir of ['drizzle', 'drizzle/meta'])
  assert((await lstat(join(root, dir))).isDirectory(), 'Unexpected migration directory: ' + dir)
const journalPath = 'drizzle/meta/_journal.json'
assert((await lstat(join(root, journalPath))).isFile(), 'Expected a regular migration journal')
const journalBytes = await readFile(join(root, journalPath))
const journal = JSON.parse(journalBytes.toString('utf8'))
assert.equal(journal.dialect, 'sqlite')
assert.equal(journal.entries[0]?.tag, '0000_wallet')
assert.equal(journal.entries[1]?.tag, '0001_observations')
assert.equal(journal.entries[2]?.tag, '0002_agent_forecasts')
for (const [index, entry] of journal.entries.entries()) {
  assert.equal(entry.idx, index)
  assert(/^\d{4}_[\w-]+$/.test(entry.tag))
  const path = 'drizzle/' + entry.tag + '.sql'
  assert(!files.has(path) && (await lstat(join(root, path))).isFile(), 'Unexpected migration: ' + path)
  const sql = await readFile(join(root, path))
  if (index === 2)
    assert.equal(
      createHash('sha256').update(sql).digest('hex'),
      '5f66211fec9b88aa8f0e7a76e9e9384c8b983b7f2af850a261786d3a0602d1a0',
      'Never change the forecast migration',
    )
  if (index === 1)
    assert.equal(
      createHash('sha256').update(sql).digest('hex'),
      '11f45e3711fb0749507f10562304c31bc9786dd80a21a93504a4188004dc3bc4',
      'Never change the applied oracle observation migration',
    )
  if (!index)
    assert.equal(
      createHash('sha256').update(sql).digest('hex'),
      '58d6ecbea62ff78d94d40e5cd99cd0ae2d9b217aa210535c074cb2a5dfa878ad',
      'Never change the applied wallet migration',
    )
  files.set(path, sql)
}
files.set(journalPath, journalBytes)
// Local receipt only. Packaging checks for stale or mixed builds and never
// includes this receipt, the source tree or the rest of dist/ in site.tar.
for (const [path, bytes] of files) sha256[path] = hash(bytes)
files.set('release.json', JSON.stringify({ origin: origin.origin, chainId: 84538453, sha256 }) + '\n')
for (const dir of ['', 'server', 'drizzle', 'drizzle/meta']) {
  const path = join(output, dir)
  await mkdir(path, { recursive: true })
  assert((await lstat(path)).isDirectory(), 'Expected a real output directory: ' + path)
}
for (const [path, bytes] of files) {
  // Replace files atomically instead of writing through an existing link.
  const temp = join(output, '.build-' + randomUUID())
  await writeFile(temp, bytes, { flag: 'wx' })
  await rename(temp, join(output, path))
}
console.log(
  JSON.stringify({
    origin: origin.origin,
    files: Object.keys(assets).length,
    bytes: bundle.length,
    gzip,
  }),
)
