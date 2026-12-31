// Build the local foreground CLI only. The portable archive is deliberately
// separate from site/Worker assets. No source tree, dotenv or credentials.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { checkJournal, checkMigration } from './release-inputs.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const name = 'OddsFlock-Mac'
const file = name + '.zip'
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const read = (name) => readFileSync(join(root, name), 'utf8')
const bundle = await build({
  absWorkingDir: root,
  entryPoints: ['scripts/mac/cli.ts'],
  platform: 'node',
  target: 'node24',
  write: false,
  bundle: true,
  format: 'esm',
  metafile: true,
  charset: 'utf8',
  legalComments: 'inline',
})
assert.equal(bundle.outputFiles.length, 1)
for (const output of Object.values(bundle.metafile.outputs))
  for (const i of output.imports) assert(i.external && isBuiltin(i.path), 'Unexpected runtime import')
const manifest = 'drizzle/meta/_journal.json'
const journal = JSON.parse(read(manifest))
checkJournal(journal)
const files = new Map([
  ['scripts/mac/cli.mjs', bundle.outputFiles[0].text],
  ['README.md', read('docs/mac-follow.md')],
  [manifest, read(manifest)],
])
for (const [i, { tag, idx }] of journal.entries.entries()) {
  assert(i === idx && /^\d{4}_[a-z0-9_-]+$/.test(tag))
  const path = 'drizzle/' + tag + '.sql'
  assert(!files.has(path))
  const sql = read(path)
  checkMigration(i, path, sql)
  files.set(path, sql)
}
files.set('SHA256SUMS', [...files].map(([f, v]) => sha(v) + '  ' + f + '\n').join(''))
const temp = mkdtempSync(join(root, '.oddsflock-package-'))
try {
  for (const [path, bytes] of files) {
    const out = join(temp, name, path)
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 })
    writeFileSync(out, bytes, { flag: 'wx', mode: 0o600 })
  }
  const env = { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC', COPYFILE_DISABLE: '1' }
  execFileSync('zip', ['-qX', file, ...[...files.keys()].map((path) => name + '/' + path)], {
    cwd: temp,
    env,
  })
  execFileSync('unzip', ['-tq', file], { cwd: temp, env })
  for (const [path, bytes] of files) {
    const contents = execFileSync('unzip', ['-p', file, name + '/' + path], {
      cwd: temp,
      env,
      maxBuffer: 8 * 1024 * 1024,
    })
    assert.equal(sha(contents), sha(bytes))
  }
  // Never replace an existing archive, including a symlink.
  linkSync(join(temp, file), join(root, file))
  console.log(JSON.stringify({ file, entries: files.size, sha256: sha(readFileSync(join(temp, file))) }))
} finally {
  rmSync(temp, { recursive: true, force: true })
}
