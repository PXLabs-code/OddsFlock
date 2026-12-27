// Run after a static export. Build, package and modify only a disposable copy.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

test('Sites archives only the checked Worker, D1 migrations and MCP metadata', async (t) => {
  // Keep the disposable tree on the same local volume as the build inputs.
  await mkdir('.px-lab', { recursive: true })
  const cwd = await mkdtemp(resolve('.px-lab', 'px-release-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await symlink(
    resolve('node_modules'),
    join(cwd, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  for (const dir of [
    'out',
    'drizzle',
    'worker',
    'src',
    'packages/agent-client',
    'packages/python',
    'docs/evidence',
    'docs/v4.2-comparison.json',
    'tsconfig.json',
    'package.json',
    'package-lock.json',
    'next.config.ts',
    'postcss.config.mjs',
  ])
    await cp(dir, join(cwd, dir), { recursive: true })
  await mkdir(join(cwd, 'scripts'))
  for (const script of [
    'scripts/build-worker.mjs',
    'scripts/build-static.mjs',
    'scripts/package-site.mjs',
    'scripts/build-sdk.mjs',
    'scripts/release-inputs.mjs',
  ])
    await cp(script, join(cwd, script))

  const site = 'appgprj_test123456789012'
  const env = { PATH: process.env.PATH, NODE_ENV: 'test' } as const
  const run = (script: string, origin = 'https://oddsflock.example') =>
    execFileSync(process.execPath, ['scripts/' + script + '.mjs'], {
      cwd,
      env: { ...env, WALLET_ORIGIN: origin, SITE_PROJECT_ID: site },
      stdio: 'pipe',
    })
  for (const file of [
    'debug.js',
    'backup.txt',
    'web3/extra.html',
    'credits.txt',
    'sdk/other.mjs',
    'markets/ai.jpg',
    'admin/index.html',
    'agents/__next.other/__PAGE__.txt',
    'demo/index.txt',
    '_next/static/chunks/app/rankings/page-12345678.js',
  ]) {
    const path = join(cwd, 'out', file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'unexpected', { flag: 'wx' })
    assert.throws(() => run('build-worker'), /Unexpected public file/)
    await unlink(path)
  }
  const page = join(cwd, 'out/web3/index.html')
  const html = await readFile(page)
  await appendFile(page, '<script>/* unexpected */</script>')
  assert.throws(() => run('build-worker'), /Unexpected inline script/)
  await writeFile(page, html)
  await appendFile(page, '<script src="/unlisted.js"></script>')
  assert.throws(() => run('build-worker'), /Missing or external script/)
  await writeFile(page, html)
  const sdk = join(cwd, 'out/sdk/v3.mjs')
  const original = await readFile(sdk)
  await appendFile(sdk, '\n// stale')
  assert.throws(() => run('build-worker'), /Stale or invalid SDK asset/)
  await writeFile(sdk, original)
  run('build-worker')
  await writeFile(join(cwd, 'dist/server/debug.txt'), 'not for release')
  const worker = 'dist/server/index.js'
  const sql = 'drizzle/0000_wallet.sql'
  const journal = 'drizzle/meta/_journal.json'
  const workerPath = join(cwd, worker)
  const source = await readFile(workerPath)
  // A known RPC endpoint occurs in the bundle but is not its login origin.
  const rpc = 'https://rpc.vibes.base.org'
  assert(source.includes(JSON.stringify(rpc)))
  assert.throws(() => run('package-site', rpc), /WALLET_ORIGIN does not match/)
  const receiptPath = join(cwd, 'dist/release.json')
  const receipt = await readFile(receiptPath, 'utf8')
  await writeFile(receiptPath, JSON.stringify({ ...JSON.parse(receipt), chainId: 42431 }))
  assert.throws(() => run('package-site'), /Rebuild for Base Vibenet/)
  await writeFile(receiptPath, JSON.stringify({ ...JSON.parse(receipt), origin: rpc }))
  assert.throws(() => run('package-site', rpc), /Compiled wallet origin/)
  await writeFile(receiptPath, receipt)
  await appendFile(workerPath, '\n// stale build')
  assert.throws(() => run('package-site'), /do not match the build receipt/)
  await writeFile(workerPath, source)
  const deployment = join(cwd, 'src/eth/deployment.ts')
  const release = await readFile(deployment)
  await appendFile(deployment, '\n// changed after export')
  assert.throws(() => run('package-site'), /Rebuild after changing src\/eth\/deployment\.ts/)
  await writeFile(deployment, release)

  for (const name of [
    'src/components/v3/account.tsx',
    'src/eth/checkout.ts',
    'src/v31/verified/snapshot.json',
    'packages/python/oddsflock.py',
    'docs/evidence/btc-recheck.json',
    'worker/index.ts',
  ]) {
    const file = join(cwd, name)
    const original = await readFile(file)
    await appendFile(file, '\n')
    assert.throws(() => run('package-site'), /Rebuild after changing/)
    await writeFile(file, original)
  }
  // Windows may deny file symlinks even to the project owner. In that case
  // exercise the same lstat/Dirent rejection with a real NTFS reparse point.
  const unsafeLink = async (source: string, target: string) => {
    try {
      await symlink(source, target)
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
      await symlink(join(cwd, 'drizzle/meta'), target, 'junction')
    }
  }
  await unsafeLink(join(cwd, 'package.json'), join(cwd, 'src/linked.ts'))
  assert.throws(() => run('package-site'), /Expected a regular source file/)
  await unlink(join(cwd, 'src/linked.ts'))
  const migration = join(cwd, sql)
  await rename(migration, migration + '.original')
  await unsafeLink(migration + '.original', migration)
  assert.throws(() => run('package-site'), /Expected a regular file/)
  await unlink(migration)
  await rename(migration + '.original', migration)

  run('package-site')
  const tar = (...args: string[]) => execFileSync('tar', args, { cwd, env })
  const archive = 'dist/site.tar'
  const hosting = '.openai/hosting.json'
  const { entries } = JSON.parse(await readFile(join(cwd, journal), 'utf8')) as {
    entries: { tag: string }[]
  }
  const paths = [worker, ...entries.map(({ tag }) => 'drizzle/' + tag + '.sql'), journal, hosting]
  assert.deepEqual(tar('-tf', archive).toString().trim().split(/\r?\n/), paths)
  assert.deepEqual(JSON.parse(tar('-xOf', archive, hosting).toString()), {
    project_id: site,
    d1: 'DB',
    r2: null,
    capabilities: ['mcp'],
  })
  assert(tar('-xOf', archive, sql).equals(await readFile(migration)))
})
