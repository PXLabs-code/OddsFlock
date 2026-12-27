import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { encode } from '../../scripts/v31-index/build'
import { project } from '../../scripts/v31-index/project'
import { seriesBySlug } from '../../src/v31/series/registry'

// Exercise the real CLI against a throwaway directory. Resolve its fixed
// snapshot destination only after changing the subprocess working directory.
test('failed builds, unmet release conditions and failed atomic replacement leave the old snapshot intact', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'px-index-atomic-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const folder = join(dir, 'src/v31/verified')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, 'snapshot.json')
  const prior = JSON.stringify(project([], []), null, 2)
  writeFileSync(file, prior)
  const history = join(dir, 'history.jsonl')
  const contract = seriesBySlug('v3')!.net.address.toLowerCase()
  const pending = { event: 'history', series: 'v3', job: '84538453:' + contract + ':3', receipt: null }
  const entry = resolve('scripts/v31-index/index.ts')
  const run = (failRename: boolean, ...flags: string[]) => {
    const boot = `
     const [bin, dir, entry, fail, ...args]=process.argv
     process.chdir(dir)
     process.argv=[bin,entry,...args]
     globalThis.fetch=async()=>{throw Error('offline')}
     if(fail==='yes'){
       const fs=require('node:fs')
       const saved=fs.renameSync
       fs.renameSync=(a,b)=>{
         if (a.startsWith(dir+'/src/v31/verified/snapshot.json.tmp-')) throw Error('injected disk failure')
         return saved(a,b)
       }
       require('node:module').syncBuiltinESMExports()
     }
     require(entry)
   `
    const log = join(dir, 'stderr.log')
    const fd = openSync(log, 'w', 0o600)
    try {
      const child = spawnSync(
        process.execPath,
        ['--import', 'tsx', '-e', boot, dir, entry, failRename ? 'yes' : 'no', ...flags, '--write'],
        { stdio: ['ignore', 'ignore', fd], timeout: 30000 },
      )
      if (child.error) throw child.error
      return { status: child.status, stderr: readFileSync(log, 'utf8') }
    } finally {
      closeSync(fd)
    }
  }
  const unchanged = () => {
    assert.equal(readFileSync(file, 'utf8'), prior)
    assert.deepEqual(readdirSync(folder), ['snapshot.json'])
  }
  writeFileSync(history, JSON.stringify(pending) + '\n{}\n')
  const partial = run(false, '--review', history)
  assert.equal(partial.status, 1, partial.stderr)
  assert.match(partial.stderr, /INDEX_INVALID_HISTORY/)
  unchanged()
  writeFileSync(history, JSON.stringify(pending) + '\n')
  const incomplete = run(false, '--review', history, '--require-complete', '--expected', '112')
  assert.equal(incomplete.status, 1, incomplete.stderr)
  assert.match(incomplete.stderr, /INDEX_INCOMPLETE/)
  unchanged()
  const disk = run(true, '--empty')
  assert.equal(disk.status, 1, disk.stderr)
  assert.match(disk.stderr, /verification_failed/)
  unchanged()
  const written = run(false, '--empty')
  assert.equal(written.status, 0, written.stderr)
  assert.equal(readFileSync(file, 'utf8'), encode(project([], [])))
  assert.deepEqual(readdirSync(folder), ['snapshot.json'])
})
