// Build from explicit, local source files only. No package installation, private DB,
// environment substitution, source maps, external imports or network probes.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { join, posix, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, version } from 'esbuild'

process.umask(0o077)
assert.equal(process.argv.length, 2, 'No build parameters are accepted')
const [major, minor] = process.versions.node.split('.').map(Number)
assert(major > 24 || (major === 24 && minor >= 22), 'Node.js >=24.22 required')
assert.equal(version, '0.28.2', 'Use the pinned project compiler')
const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const dir = 'scripts/reconciliation/'
const entries = [
  'capture',
  'incident-activity',
  'incident-cash',
  'incident-fills',
  'site-activity-replay',
  'incident-references',
  'incident-windows',
]
const displayOnly = new Set(['site-activity-replay', 'incident-references', 'incident-windows'])
const sample = 'docs/reconciliation/evidence/public-cache-20261229.json'
const samplePin = '43434d5ecfbbc4c990597bb168ab8b2fb9918ad5cd75ba312e0d7daff3247155'
const builtins = new Set([
  'node:crypto',
  'node:fs',
  'node:path',
  'node:sqlite',
  'node:timers/promises',
  'node:url',
])
const allowed = new Set([
  ...[
    ...entries,
    'archive',
    'capture-core',
    'chain',
    'incident-fill-events',
    'jobs',
    'markets',
    'pages',
    'public-read',
    'references',
    'xtx',
  ].map((name) => dir + name + '.ts'),
  ...['amount', 'checkpoint', 'model', 'polygon', 'ranking', 'transactions'].map(
    (name) => 'src/features/reconciliation/' + name + '.ts',
  ),
  'src/features/trading/observations.ts',
  'src/features/trading/period-activity.ts',
  'src/features/leaderboard/integrity.ts',
  'src/features/leaderboard/purchases.ts',
  'src/lib/accounting.ts',
  'src/lib/metrics.ts',
  'src/services/polymarket/fields.ts',
  'src/services/polymarket/trades.ts',
  'src/types/model.ts',
])

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const sources = new Map()
function source(name) {
  if (!sources.has(name)) {
    const path = join(root, name)
    assert(realpathSync(path) === path && lstatSync(path).isFile(), 'Unsafe input: ' + name)
    sources.set(name, readFileSync(path))
  }
  return sources.get(name)
}
const excerpt = source(sample)
assert.equal(sha256(excerpt), samplePin, 'Unexpected public sample')
const encodedSample = excerpt.toString('base64')
const embedded = "Buffer.from('" + encodedSample + "', 'base64')"
const sampleURL = "new URL('../../" + sample + "', import.meta.url)"
function replaceOnce(text, needle, value) {
  const parts = text.split(needle)
  assert.equal(parts.length, 2, 'Unexpected source shape: ' + needle)
  return parts[0] + value + parts[1]
}

const guard = 'if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {'
function moduleText(path, entry) {
  const text = source(path).toString('utf8').replaceAll('\r\n', '\n')
  if (
    (path === dir + 'capture.ts' && entry !== 'capture') ||
    (path === dir + 'site-activity-replay.ts' && entry === 'incident-windows')
  ) {
    // import.meta.url points to the combined bundle. Only the outer CLI
    // may execute. Refuse to cut through any following top-level code.
    const pieces = text.split('\n' + guard + '\n')
    assert.equal(pieces.length, 2, 'Unexpected nested CLI guard: ' + path)
    assert(/^(?:  [^\n]*\n)+\}\n?$/.test(pieces[1]), 'Unexpected nested CLI tail: ' + path)
    return pieces[0]
  }
  if (path === dir + 'incident-fill-events.ts') {
    assert(text.includes("export const sourceDigest = '" + samplePin + "'"))
    assert(text.includes("requireFact(digest(bytes) === sourceDigest, 'FILL_SOURCE')"))
    return replaceOnce(
      text,
      'const url = ' + sampleURL + "\n  const bytes = readFileSync(url, 'utf8')",
      'const bytes = ' + embedded + ".toString('utf8')",
    )
  }
  return text
}

async function bundle(entry) {
  const result = await build({
    entryPoints: [dir + entry + '.ts'],
    outfile: entry + '.mjs',
    absWorkingDir: root,
    bundle: true,
    platform: 'node',
    target: 'node24.22',
    format: 'esm',
    tsconfigRaw: {},
    write: false,
    metafile: true,
    logLevel: 'silent',
    plugins: [
      {
        name: 'read-kit',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ kind, path, importer }) => {
            if (builtins.has(path)) return { path, external: true }
            let id = posix.normalize(path)
            if (kind !== 'entry-point') {
              assert(kind === 'import-statement' && (path.startsWith('.') || path.startsWith('@/')))
              id = path.startsWith('@/')
                ? 'src/' + path.slice(2)
                : posix.join(posix.dirname(importer), path)
              if (!posix.extname(id)) id += '.ts'
            }
            assert(allowed.has(id), 'Unexpected module: ' + id)
            return { path: id, namespace: 'repo' }
          })
          builder.onLoad({ filter: /.*/, namespace: 'repo' }, ({ path }) => ({
            contents: moduleText(path, entry),
            loader: 'ts',
          }))
        },
      },
    ],
  })
  assert.equal(result.warnings.length, 0)
  assert.equal(result.outputFiles.length, 1)
  const output = result.outputFiles[0]
  const [meta] = Object.values(result.metafile.outputs)
  assert(meta.imports.every((item) => item.external && builtins.has(item.path)))
  assert.equal(output.text.split('if (process.argv[1] &&').length, 2, 'Expected one CLI per bundle')
  assert.equal(output.text.split('import.meta.url').length, displayOnly.has(entry) ? 2 : 3)
  assert.equal(
    output.text.includes(encodedSample),
    displayOnly.has(entry) || ['incident-activity', 'incident-fills'].includes(entry),
  )
  assert(!output.text.includes('../../docs/') && !output.text.includes(root))
  return output.contents
}

const artifacts = new Map()
source(dir + 'build-read-kit.mjs')
for (const name of entries) artifacts.set(name + '.mjs', await bundle(name))
artifacts.set('archive.sql', source(dir + 'archive.sql'))
artifacts.set('README.md', source('docs/reconciliation/read-kit.md'))

const lab = join(root, '.px-lab')
mkdirSync(lab, { recursive: true, mode: 0o700 })
assert(lstatSync(lab).isDirectory() && realpathSync(lab) === lab, 'Unsafe .px-lab')
const out = mkdtempSync(join(lab, 'read-kit-'))
const save = (name, data) => writeFileSync(join(out, name), data, { flag: 'wx', mode: 0o600 })
for (const [name, data] of artifacts) save(name, data)

// Run the actual CLI guards in the fresh kit directory. No credentials,
// writes or network calls. Even a caught fetch attempt must fail the build.
const deny =
  'data:text/javascript,' +
  encodeURIComponent(
    "for(const key of ['fetch','WebSocket','EventSource']) Object.defineProperty(globalThis,key,{value:function(){process.exit(97)}})",
  )
function smoke(entry, args, status, reason) {
  const child = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      '--permission',
      '--allow-fs-read=' + out,
      '--import',
      deny,
      entry + '.mjs',
      ...args,
    ],
    { cwd: out, env: {}, encoding: 'utf8', timeout: 20000 },
  )
  assert.equal(child.status, status, 'Offline smoke failed: ' + entry)
  const report = JSON.parse(child.stdout + child.stderr)
  assert.equal(report.reason, reason, 'Unexpected CLI result: ' + entry)
  assert.equal(report.requests ?? report.networkRequests ?? 0, 0)
}
smoke('capture', [], 1, 'USAGE')
smoke('incident-activity', [], 2, 'USAGE')
smoke('incident-cash', [], 2, 'CASH_USAGE')
smoke('incident-fills', [], 2, 'FILL_USAGE')
smoke('site-activity-replay', [], 1, 'RECEIPTS_PIN')
smoke('incident-references', [], 1, 'ARCHIVE_UNVERIFIED')
smoke('incident-windows', [], 1, 'USAGE')
smoke('incident-references', ['.'], 1, 'ARCHIVE_UNVERIFIED')
smoke('incident-windows', ['.', '0'.repeat(64), '.', '1'.repeat(64)], 1, 'INVALID_EVIDENCE')
smoke('capture', ['status', 'offline'], 2, 'NO_CAPTURE')
smoke('incident-activity', ['replay', 'offline'], 2, 'NO_CAPTURE')
smoke('incident-cash', ['replay', '0'.repeat(64)], 2, 'CORRUPT_ARTIFACT')
smoke('incident-fills', ['replay', '0'.repeat(64)], 2, 'INVALID_EVIDENCE')

const hashes = (files) =>
  Object.fromEntries([...files.keys()].sort().map((key) => [key, sha256(files.get(key))]))
const inputs = hashes(sources)
const sourcePin = sha256(JSON.stringify(inputs))
const manifest =
  JSON.stringify(
    {
      schema: 1,
      runtime: 'node >=24.22.0',
      esbuild: version,
      sourcePin,
      inputs,
      files: hashes(artifacts),
    },
    null,
    2,
  ) + '\n'
assert.deepEqual(readdirSync(out).sort(), [...artifacts.keys()].sort())
for (const [name, data] of artifacts) assert.equal(sha256(readFileSync(join(out, name))), sha256(data))
save('manifest.json', manifest)
console.log(
  JSON.stringify({ directory: relative(root, out), sourcePin, manifestSha256: sha256(manifest) }),
)
