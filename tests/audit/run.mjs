// One offline QA invocation. The real-time soak and public reads are separate, opt-in probes.
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import assert from 'node:assert/strict'
assert.equal(process.argv[2], '--isolated')
assert.equal(process.env.WALLET_ORIGIN, 'https://oddsflock.invalid')
assert.ok(process.env.PX_D1_TOOLS, 'Run inside the local QA image')
const options = { stdio: 'inherit', env: { ...process.env, ODDSFLOCK_TEST_TRANSFER: '1' } }
execFileSync('npm', ['run', 'build:worker'], options)
const files = readdirSync('tests/audit')
  .filter((f) => f.endsWith('.audit.mjs'))
  .sort()
  .map((f) => 'tests/audit/' + f)
assert.ok(files.length)
execFileSync(process.execPath, ['--import', 'tsx', '--test', '--test-timeout=240000', ...files], options)
for (const probe of ['scan-cadence', 'cutpoints', 'state-cost']) {
  execFileSync(
    process.execPath,
    ['--import', 'tsx', 'tests/audit/' + probe + '.mjs', '--isolated'],
    options,
  )
}
