// Build a single Worker module. Only the explicit Next public export and its
// wallet API handler are bundled. Never copy the project tree or .env files.
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, readdir, copyFile, lstat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, extname } from 'node:path'
import { gzipSync } from 'node:zlib'
import assert from 'node:assert/strict'

const root = fileURLToPath(new URL('../', import.meta.url))
const input = join(root, 'out')
const output = join(root, 'dist')
const origin = new URL(process.env.WALLET_ORIGIN || 'https://predictx.invalid')
assert.equal(origin.protocol, 'https:')
assert.equal(
  origin.origin,
  process.env.WALLET_ORIGIN || 'https://predictx.invalid',
  'WALLET_ORIGIN must be an exact HTTPS origin, without a slash',
)
assert(!origin.username && !origin.password)
assert(!process.env.NEXT_PUBLIC_BASE_PATH, 'Worker requires a root deployment')
assert(
  !process.env.NEXT_PUBLIC_SUPABASE_URL && !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  'The standalone Worker uses local demo storage. Remove Supabase settings or configure its connect-src first.',
)
if (!process.env.WALLET_ORIGIN)
  console.warn('Local build only: public sign-in disabled. Set WALLET_ORIGIN for deployment.')
const hash = (data) => createHash('sha256').update(data).digest('base64')
const types = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
}
const assets = Object.create(null)
const paths = (await readdir(input, { recursive: true })).sort()
for (const path of paths) {
  const file = join(input, path)
  const info = await lstat(file)
  if (info.isDirectory()) continue
  assert(info.isFile() && !path.split('/').some((p) => p.startsWith('.')), 'Unexpected file: ' + path)
  const type = types[extname(path)]
  assert(type, 'Unknown public file type: ' + path)
  const raw = await readFile(file)
  const binary = !type.startsWith('text/') && type !== 'image/svg+xml'
  const data = raw.toString(binary ? 'base64' : 'utf8')
  const entry = { binary, type, data, etag: '"' + hash(raw) + '"' }
  if (type.startsWith('text/html')) {
    // Authorize exactly the bootstrap scripts in this exported document.
    const scripts = new Set()
    for (const match of data.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (!match[2] || /\bsrc\s*=/i.test(match[1])) continue
      scripts.add("'sha256-" + hash(match[2].replaceAll('\r\n', '\n')) + "'")
    }
    entry.scripts = [...scripts].join(' ')
  }
  assets['/' + path] = entry
}
for (const route of [
  '/index.html',
  '/web3/index.html',
  '/web3/receipts/index.html',
  '/market/index.html',
  '/404.html',
])
  assert(assets[route], route + ' missing')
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
await mkdir(join(output, 'server'), { recursive: true })
await mkdir(join(output, 'drizzle/meta'), { recursive: true })
await writeFile(join(output, 'server/index.js'), bundle)
const journal = JSON.parse(await readFile(join(root, 'drizzle/meta/_journal.json'), 'utf8'))
assert.equal(journal.dialect, 'sqlite')
assert.equal(journal.entries[0]?.tag, '0000_wallet')
for (const [index, entry] of journal.entries.entries()) {
  assert.equal(entry.idx, index)
  assert(/^\d{4}_[\w-]+$/.test(entry.tag))
  const path = 'drizzle/' + entry.tag + '.sql'
  const sql = await readFile(join(root, path))
  if (!index)
    assert.equal(
      createHash('sha256').update(sql).digest('hex'),
      '58d6ecbea62ff78d94d40e5cd99cd0ae2d9b217aa210535c074cb2a5dfa878ad',
      'Never change the applied wallet migration',
    )
  await copyFile(join(root, path), join(output, path))
}
await copyFile(join(root, 'drizzle/meta/_journal.json'), join(output, 'drizzle/meta/_journal.json'))
console.log(
  JSON.stringify({
    origin: origin.origin,
    files: Object.keys(assets).length,
    bytes: bundle.length,
    gzip,
  }),
)
