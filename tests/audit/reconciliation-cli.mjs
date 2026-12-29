// Exercise the actual command boundary across independent processes. Synthetic
// evidence lives in a new private temporary tree. No external job is executed.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Archive } from '../../scripts/reconciliation/archive.ts'
import { fixture } from '../unit/reconciliation-bundle.ts'
import { digest } from '../../scripts/reconciliation/pages.ts'

assert.deepEqual(process.argv.slice(2), ['--isolated'])
process.umask(0o077)
const root = mkdtempSync(join(tmpdir(), 'of-offline-cli-'))
const inbox = join(root, '.px-lab', 'reconciliation', 'inbox')
const tsx = import.meta.resolve('tsx')
const cli = resolve('scripts/reconciliation/cli.ts')
const childEnv = {
  PATH: process.env.PATH,
  HOME: root,
  TSX_TSCONFIG_PATH: resolve('tsconfig.json'),
  NODE_NO_WARNINGS: '1',
}
function run(expected, ...argv) {
  const child = spawnSync(process.execPath, ['--import', tsx, cli, ...argv], {
    cwd: root,
    encoding: 'utf8',
    env: childEnv,
    timeout: 30000,
  })
  assert.equal(child.status, expected, argv[0] + ' ' + (child.stderr || child.stdout).slice(0, 400))
  return JSON.parse(child.stdout)
}
function put(name, content) {
  writeFileSync(join(inbox, name), JSON.stringify(content))
  return name
}
const db = new Archive(':memory:')
try {
  mkdirSync(inbox, { recursive: true, mode: 0o700 })
  const { bundle, findings } = fixture(db, Math.floor(Date.now() / 1000) - 86430)
  const manifest = db.sql
    .prepare('SELECT id FROM artifacts ORDER BY rowid')
    .all()
    .map(({ id }, i) => {
      const { source, request, upstream, captured, status, bytes } = db.get(id)
      const path = 'input-' + i + '.json'
      writeFileSync(join(inbox, path), bytes)
      return { id, source, request, upstream, captured, status, path, sha256: digest(bytes) }
    })
  const data = put('case.json', bundle)
  const src = put('manifest.json', manifest)
  const raw = put('audit.json', bundle.audit)
  assert.equal(run(2, 'replay', raw).eligible.amount, false)
  assert.equal(
    run(1, 'import', put('changed.json', [manifest[0], { ...manifest[1], sha256: '0'.repeat(64) }])).code,
    'IMPORT_DIGEST',
  )
  assert.deepEqual(run(0, 'summary').artifacts, [])
  const first = run(0, 'import', src)
  assert.equal(first.imported, manifest.length)
  assert.deepEqual(run(0, 'import', src), first)
  const blocked = run(2, 'assess', data)
  assert.equal(blocked.result.status, 'INCOMPLETE')
  const { inputDigest } = run(0, 'digest', data)
  const reason = {
    inputDigest,
    findings,
    rationale: 'Isolated synthetic scenario testing the command boundary only.',
  }
  assert.equal(
    run(1, 'review', data, put('wrong.json', { ...reason, inputDigest: '0'.repeat(64) })).code,
    'WRONG_REVIEW_SCOPE',
  )
  run(0, 'review', data, put('review.json', reason))
  const { id, result } = run(0, 'assess', data)
  assert.equal(result.status, 'VERIFIED')
  assert.equal(result.metrics.economic.value, '50000000')
  assert.equal(result.metrics.roi.denominator, '100000000')
  assert.deepEqual(run(0, 'restore', id).report, result)
  assert.equal(run(0, 'checkpoint', bundle.audit.wallet, '86401').assessment, id)
  const page = run(0, 'journal', id)
  assert.equal(page.total, 1)
  assert.equal(page.rows[0].entries[0].event_type, 'BUY')
  assert.equal(page.rows[0].entries[0].cash_amount, '-100000000')
  assert.equal(run(0, 'journal', id, '1').rows.length, 0)
  const index = run(0, 'stage-operations', id)
  assert.equal(index.stagingOnly, true)
  assert.equal(run(0, 'staged', index.stream).frame.body.total, 1)
  const tape = run(0, 'stage-tape', id)
  assert.equal(run(0, 'staged', tape.stream).frame.body.rows.length, 1)
  assert.equal(
    run(1, 'stage-board', put('incomplete.json', { ids: [id], period: 'day' })).code,
    'PARTIAL_ROSTER',
  )
  assert.equal(run(1, 'xtx', id).code, 'INCIDENT_SCOPE')
  const state = run(0, 'summary')
  assert.equal(state.jobs.length, 0)
  assert.equal(state.assessments.length, 2)
  console.log(
    JSON.stringify({
      synthetic: true,
      artifacts: manifest.length,
      reviewRequired: true,
      denominator: result.metrics.roi.denominator,
      economic: result.metrics.economic.value,
      repeatable: true,
      operationRows: 1,
      signals: 1,
      singleMemberBoardRefused: true,
      incidentRefused: true,
      networkJobs: 0,
    }),
  )
} finally {
  db.close()
  rmSync(root, { recursive: true, force: true })
}
