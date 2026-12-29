import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const id = '05560fe9-eb82-41d3-bd00-bcb776050e71'
function run(args: string[], status: number, header = id, retry?: string, noStore = true) {
  const program = `
    import assert from 'node:assert/strict'
    process.argv = ['node','scripts/paper-clock.mjs', ...${JSON.stringify(args)}]
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://clock.invalid/api/paper-clock/')
      assert.equal(options.credentials,'omit')
      assert.equal(options.redirect, 'error')
      assert.equal(options.cache, 'no-store')
      assert(options.signal instanceof AbortSignal)
      assert(!options.body && !options.headers)
      return new Response(${status === 204 ? 'null' : "'private-response-body'"}, {
        status: ${status},
        headers: ${JSON.stringify({
          'X-OddsFlock-Pulse': header,
          'Cache-Control': noStore ? 'no-store' : 'public',
          ...(retry ? { 'Retry-After': retry } : {}),
        })}
      })
    }
    await import('./scripts/paper-clock.mjs')
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    env: { NODE_ENV: 'test', WALLET_ORIGIN: 'https://clock.invalid' },
    encoding: 'utf8',
    timeout: 7500,
  })
  assert.ifError(result.error)
  assert.doesNotMatch(result.stdout + result.stderr, /private-response-body|sensitive-value/)
  return {
    code: result.status,
    lines: result.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((s) => JSON.parse(s)),
  }
}
test('one shot and bounded clocks return only the generated id, without selecting or visiting accounts', () => {
  for (const args of [[], ['--run-for', '1']]) {
    const result = run(args, 204)
    assert.equal(result.code, 0)
    assert.deepEqual(
      result.lines.map((l) => l.event),
      ['clock_start', 'clock_result', 'clock_end'],
    )
    assert.equal(result.lines[1].pulseId, id)
    assert.equal(result.lines[1].ok, true)
  }
})
test('the clock refuses cached and uncorrelated success, does not echo bad headers and respects cooldown', () => {
  for (const [result, reason] of [
    [run([], 204, 'sensitive-value'), 'MISSING_ID'],
    [run([], 204, id, undefined, false), 'CACHE'],
    [run([], 403, ''), 'HTTP'],
    [run([], 429, '', '300'), 'HTTP'],
    [run(['--run-for', '1'], 503, '', '120'), 'HTTP'],
  ] as const) {
    assert.equal(result.code, 1)
    assert.equal(result.lines[1].ok, false)
    assert.equal(result.lines[1].reason, reason)
    assert.equal(result.lines[2].attempts, 1)
    assert.equal(result.lines[2].failures, 1)
  }
})
test('no clock command can include a slot, wallet, caller-supplied time or unbounded duration', () => {
  for (const args of [
    ['--serve', '1'],
    ['--run-for', '86401'],
    ['--slot', '8'],
    ['--run-for', '1.5'],
  ]) {
    const result = run(args, 204)
    assert.equal(result.code, 1)
    assert.equal(result.lines.length, 0)
  }
})
