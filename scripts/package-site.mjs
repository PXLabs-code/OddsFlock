// Validate the paths consumed by Sites, and archive only the compiled
// Worker and the deployment metadata. Nothing is published by this command.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const site = process.env.SITE_PROJECT_ID
assert(site && /^appgprj_[A-Za-z0-9]{16,64}$/.test(site), 'An existing SITE_PROJECT_ID is required')
const origin = new URL(process.env.WALLET_ORIGIN || '')
assert.equal(origin.protocol, 'https:')
assert.equal(origin.origin, process.env.WALLET_ORIGIN)
assert(!origin.hostname.endsWith('.invalid'))
const code = await readFile(join(root, 'dist/server/index.js'), 'utf8')
assert(code.includes(JSON.stringify(origin.origin)), 'WALLET_ORIGIN does not match this build')
const journalPath = 'drizzle/meta/_journal.json'
const journal = JSON.parse(await readFile(join(root, journalPath), 'utf8'))
assert.equal(journal.entries[0]?.tag, '0000_wallet')
const sql = journal.entries.map(({ tag }) => {
  assert(/^\d{4}_[\w-]+$/.test(tag))
  return 'drizzle/' + tag + '.sql'
})
for (const path of [journalPath, ...sql]) {
  assert.equal(await readFile(join(root, path), 'utf8'), await readFile(join(root, 'dist', path), 'utf8'))
}
await mkdir(join(root, 'dist/.openai'), { recursive: true })
await writeFile(
  join(root, 'dist/.openai/hosting.json'),
  JSON.stringify({ project_id: site, d1: 'DB', r2: null }) + '\n',
)
const paths = ['dist/server/index.js', ...sql, journalPath]
const destination = join(root, 'dist/site.tar')
// Migration discovery is relative to the archive root, not dist/server.
execFileSync(
  'tar',
  ['--format=ustar', '-cf', destination, ...paths, '-C', 'dist', '.openai/hosting.json'],
  { cwd: root },
)
const entries = execFileSync('tar', ['-tf', destination], { encoding: 'utf8' }).trim().split('\n')
assert.deepEqual(entries, [...paths, '.openai/hosting.json'])
console.log('Checked archive paths:', entries.join(', '))
console.log(destination)
