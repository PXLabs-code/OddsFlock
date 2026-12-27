import assert from 'node:assert/strict'
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { execute } from './execute'
import { checkReport } from './report'

const file = 'docs/evidence/v32-local.json'
function readReport() {
  const stat = lstatSync(file)
  assert(stat.isFile() && stat.size > 0 && stat.size <= 8192)
  return checkReport(JSON.parse(readFileSync(file, 'utf8')))
}
async function main() {
  const args = process.argv.slice(2)
  assert(
    args.length === 1 && ['--smoke', '--full', '--write', '--check', '--repeat'].includes(args[0]),
    'Expected one local replay mode',
  )
  const [mode] = args
  if (mode === '--check') {
    const summary = readReport()
    console.log('Offline consistency only', summary.proof.ledgerSha256)
    return
  }
  const prior = mode === '--repeat' ? readReport() : undefined
  const result = await execute(mode === '--smoke' ? 'smoke' : 'full', true)
  if (mode !== '--smoke') checkReport(result)
  if (prior) assert.equal(result.proof.ledgerSha256, prior.proof.ledgerSha256)
  if (mode === '--write') {
    const tmp = file + '.' + process.pid + '.tmp'
    writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
    assert.deepEqual(readReport(), result)
  }
  console.log(JSON.stringify(result))
}
main().catch((e: unknown) => {
  const at =
    e instanceof Error
      ? e.stack
          ?.split('\n')
          .filter((s) => /v32-replay\/.+\.ts:\d+:\d+/.test(s))
          .slice(0, 3)
      : []
  console.error(
    String(e)
      .replace(/0x[a-f0-9]{40,}/gi, '[hex]')
      .slice(0, 240),
    at,
  )
  process.exitCode = 1
})
