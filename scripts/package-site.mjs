// Validate the paths consumed by Sites, and archive only the compiled
// Worker and the deployment metadata. Nothing is published by this command.
import { releaseInputs } from './release-inputs.mjs'
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const site = process.env.SITE_PROJECT_ID
assert(site && /^appgprj_[A-Za-z0-9]{16,64}$/.test(site), 'An existing SITE_PROJECT_ID is required')
const origin = new URL(process.env.WALLET_ORIGIN || '')
assert.equal(origin.protocol, 'https:')
assert.equal(origin.origin, process.env.WALLET_ORIGIN)
assert(!/(^|\.)invalid\.?$/.test(origin.hostname))
for (const dir of ['dist', 'dist/server', 'dist/drizzle', 'dist/drizzle/meta', 'drizzle', 'drizzle/meta'])
  assert((await lstat(join(root, dir))).isDirectory(), 'Expected a real directory: ' + dir)
async function regularFile(path) {
  const file = join(root, path)
  assert((await lstat(file)).isFile(), 'Expected a regular file: ' + path)
  return readFile(file)
}
const receipt = JSON.parse((await regularFile('dist/release.json')).toString('utf8'))
assert.equal(receipt.origin, origin.origin, 'WALLET_ORIGIN does not match this build')
assert.equal(receipt.chainId, 84538453, 'Rebuild for Base Vibenet before packaging')
const worker = 'dist/server/index.js'
const code = await regularFile(worker)
// Verify the actual adapter binding, not just a matching URL somewhere in the
// front-end bundle (the same fixed literal used by the local D1 check).
assert.deepEqual(
  code.toString('utf8').match(/WALLET_ORIGIN:"https:\/\/[^"]+"/g),
  ['WALLET_ORIGIN:' + JSON.stringify(origin.origin)],
  'Compiled wallet origin does not match the release',
)
const files = new Map([[worker, code]])
const journalPath = 'drizzle/meta/_journal.json'
const journalBytes = await regularFile(journalPath)
const journal = JSON.parse(journalBytes.toString('utf8'))
assert.equal(journal.dialect, 'sqlite')
assert.equal(journal.entries[0]?.tag, '0000_wallet')
assert.equal(journal.entries[1]?.tag, '0001_observations')
assert.equal(journal.entries[2]?.tag, '0002_agent_forecasts')
const releaseText = (await regularFile('src/v3/release.ts')).toString('utf8')
assert(
  /block:\s*[1-9][0-9]*n/.test(releaseText) && /count:\s*(?:[2-5]\d|6[0-4])[,\s]/.test(releaseText),
  'Publish the verified Vibenet market catalogue before packaging',
)
for (const match of releaseText.matchAll(/(?:address|signer|oracle):\s*['"](0x[\da-fA-F]{40})['"]/g)) {
  assert(code.includes(match[1]), 'Deployment is missing from site build')
}
for (const [index, { idx, tag }] of journal.entries.entries()) {
  assert.equal(idx, index)
  assert(/^\d{4}_[\w-]+$/.test(tag))
  const path = 'drizzle/' + tag + '.sql'
  assert(!files.has(path), 'Duplicate migration: ' + path)
  files.set(path, await regularFile(path))
}
files.set(journalPath, journalBytes)
const sha256 = {}
for (const path of await releaseInputs(root)) {
  sha256[path] = createHash('sha256')
    .update(await regularFile(path))
    .digest('base64')
  assert.equal(receipt.sha256?.[path], sha256[path], 'Rebuild after changing ' + path)
}
for (const [path, bytes] of files) {
  if (path !== worker)
    assert(bytes.equals(await regularFile('dist/' + path)), 'Migration changed after build: ' + path)
  const built = path === worker ? 'server/index.js' : path
  sha256[built] = createHash('sha256').update(bytes).digest('base64')
}
assert.deepEqual(receipt.sha256, sha256, 'Release files do not match the build receipt')
const hosting = '.openai/hosting.json'
files.set(hosting, JSON.stringify({ project_id: site, d1: 'DB', r2: null, capabilities: ['mcp'] }) + '\n')

// Stage the exact bytes checked above. tar must never follow a link, capture an
// unexpected directory entry or pick up an unrelated file in the project.
const destination = join(root, 'dist/site.tar')
const stage = await mkdtemp(join(root, 'dist/.site-'))
try {
  for (const [path, bytes] of files) {
    await mkdir(join(stage, dirname(path)), { recursive: true })
    await writeFile(join(stage, path), bytes, { flag: 'wx' })
  }
  const options = { cwd: stage, env: { PATH: process.env.PATH } }
  const paths = [...files.keys()]
  // Migration discovery is relative to the archive root, not dist/server.
  execFileSync('tar', ['--format=ustar', '-cf', 'site.tar', ...paths], options)
  const entries = execFileSync('tar', ['-tf', 'site.tar'], options).toString().trim().split(/\r?\n/)
  assert.deepEqual(entries, paths)
  const metadata = join(root, 'dist/.openai')
  await mkdir(metadata, { recursive: true })
  assert((await lstat(metadata)).isDirectory(), 'Expected a real deployment metadata directory')
  await rename(join(stage, hosting), join(root, 'dist', hosting))
  await rename(join(stage, 'site.tar'), destination)
  console.log('Checked archive paths:', entries.join(', '))
} finally {
  await rm(stage, { recursive: true, force: true })
}
console.log(destination)
