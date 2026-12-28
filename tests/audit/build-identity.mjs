// Build twice in one isolated, throwaway QA container. Never deploy or change the receipt.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

assert.equal(process.argv[2], '--isolated')
assert.equal(process.env.WALLET_ORIGIN, 'https://oddsflock.invalid')
const pack = process.argv[3] === '--archive'
const env = pack
  ? {
      ...process.env,
      WALLET_ORIGIN: 'https://oddsflock.example',
      SITE_PROJECT_ID: 'appgprj_test123456789012',
    }
  : process.env

function build() {
  execFileSync('npm', ['run', 'build:worker'], { stdio: 'inherit', env })
  if (pack) execFileSync('npm', ['run', 'package:site'], { stdio: 'inherit', env })
  const archive = pack ? createHash('sha256').update(readFileSync('dist/site.tar')).digest('hex') : null
  const id = readFileSync('.next/BUILD_ID', 'utf8').trim()
  assert.ok(id.length > 0)
  const files = new Map()
  for (const entry of readdirSync('out', { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const name = entry.parentPath + '/' + entry.name
    files.set(name.replaceAll(id, '<build>'), readFileSync(name))
  }
  const inputs = JSON.parse(readFileSync('dist/release.json', 'utf8')).sha256
  const digest = createHash('sha256').update(readFileSync('dist/server/index.js')).digest('hex')
  delete inputs['server/index.js']
  return { id, files, inputs, digest, archive }
}

const a = build()
const b = build()
assert.deepEqual(b.inputs, a.inputs)
const all = new Set([...a.files.keys(), ...b.files.keys()])
const changed = [],
  unexplained = []
for (const path of all) {
  const x = a.files.get(path)
  const y = b.files.get(path)
  if (x && y && x.equals(y)) continue
  changed.push(path)
  if (
    !x ||
    !y ||
    !/\.(txt|html|js|css)$/.test(path) ||
    x.toString().replaceAll(a.id, '<build>') !== y.toString().replaceAll(b.id, '<build>')
  )
    unexplained.push(path)
}
console.log(
  JSON.stringify({
    probe: 'build-identity',
    sameInputs: Object.keys(a.inputs).length,
    equalBuildId: a.id === b.id,
    workers: [a.digest, b.digest],
    archives: pack ? [a.archive, b.archive] : undefined,
    files: all.size,
    changed: changed.length,
    normalizedDifferenceCount: unexplained.length,
    nonmatchingFiles: unexplained,
  }),
)
assert.equal(a.id, b.id)
assert.deepEqual(changed, [])
assert.equal(a.digest, b.digest)
assert.equal(a.archive, b.archive)
