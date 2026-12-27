import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import type { PaperArchive } from '../../src/v5/paper/books'
import { newLedger } from '../../src/v5/paper/accounting'
import { advance, freeze } from '../../src/v5/paper/engine'
import { defaults, paperVersion, type PaperSignal, type Print } from '../../src/v5/paper/model'
import { reviewArchive, reviewFile } from '../../src/v5/paper/verify'

const start = 1_790_000_000
const condition = '0x' + 'f'.repeat(64)
function signal(offset: number, side: Print['side'], size: number): PaperSignal {
  return {
    condition,
    side,
    token: '1',
    title: 'Only a test',
    outcome: 'Higher',
    at: start + offset,
    priceMicro: 200000,
    sizeMicro: size * 1e6,
    legs: 1,
  }
}
const quote = (at: number, side: Print['side'], price: number, size = 100): Print => ({
  side,
  token: '1',
  at: start + at,
  priceMicro: price,
  sizeMicro: size * 1e6,
})
function sample(): PaperArchive {
  const rules = { ...defaults, capitalMicro: 10_000000, copyBps: 10000 }
  const initial = newLedger(rules, start)
  const step = advance(initial, rules, {
    from: start + 1,
    through: start + 600,
    duplicates: 0,
    signals: [
      signal(1, 'SELL', 1),
      signal(50, 'BUY', 10),
      signal(100, 'BUY', 10),
      signal(150, 'SELL', 1),
      signal(160, 'BUY', 6),
      signal(590, 'BUY', 5),
    ],
    markets: [
      {
        condition,
        prints: [
          quote(62, 'SELL', 230000),
          quote(111, 'BUY', 451111, 20),
          quote(162, 'BUY', 561001),
          quote(217, 'SELL', 700000),
          quote(230, 'BUY', 459999),
          quote(500, 'SELL', 500000),
        ],
      },
    ],
  })
  const journal = step.entries.map((e, i) => ({ ...e, seq: i + 1 }))
  const through = start + 600
  return {
    schema: 'oddsflock.paper.v1',
    simulated: true,
    asOf: through + 90,
    history: [step.point],
    journal,
    book: {
      id: '22ae94c6-abf6-42ba-95f0-afc58ad928fb',
      version: paperVersion,
      source: '0x' + '3'.repeat(40),
      createdAt: start,
      updatedAt: through + 90,
      start,
      end: null,
      mode: 'forward',
      status: 'active',
      revision: 1,
      rules,
      ledger: step.ledger,
    },
  }
}

test('offline review reconstructs holdings and each independently rounded movement from exported entries', () => {
  const valid = sample()
  assert.equal(valid.book.ledger.pending.length, 1)
  assert(valid.journal.some((e) => e.reason === 'market_cap'))
  assert(valid.journal.some((e) => e.reason === 'volume_limit'))
  assert(valid.journal.some((e) => e.reason === 'no_inventory'))
  const expected = { ok: true, entries: 5, checkpoints: 1, unpriced: 0, simulated: true }
  assert.deepEqual(reviewArchive(valid), expected)
  assert.deepEqual(reviewFile(new TextEncoder().encode(JSON.stringify(valid))), expected)
  const frozen = freeze(valid.book.ledger, valid.book.rules, 'stopped')
  valid.book.status = 'stopped'
  valid.book.ledger = frozen.ledger
  valid.book.revision++
  valid.journal.push({ ...frozen.entries[0], seq: 6 })
  valid.history.push(frozen.point)
  assert.deepEqual(reviewArchive(valid), { ...expected, entries: 6, checkpoints: 2 })
})

test('catches inconsistent simulated balances, quantities, charge bases, prices, windows, marks and checkpoints', () => {
  const examples: ((a: PaperArchive) => void)[] = [
    (a) => a.book.ledger.positions[0].basisMicro++,
    (a) => a.book.ledger.positions[0].sizeMicro++,
    (a) => a.book.ledger.positions[0].mark!.netMicro++,
    (a) => (a.book.ledger.positions[0].mark!.at = a.book.start),
    (a) => a.book.ledger.peakMicro++,
    (a) => (a.book.ledger.returnBps = 12345),
    (a) => a.book.ledger.realizedMicro++,
    (a) => a.book.ledger.feesMicro++,
    (a) => a.book.ledger.volumeMicro++,
    (a) => (a.book.ledger.positions = []),
    (a) => (a.book.ledger.pending = []),
    (a) => (a.book.ledger.pending[0].at = a.journal[0].signal.at),
    (a) => a.book.ledger.cashMicro++,
    (a) => (a.book.ledger.drawdownBps = 1234),
    (a) => (a.journal[0].status = 'filled'),
    (a) => a.journal[1].cashAfterMicro++,
    (a) => a.journal[1].grossMicro++,
    (a) => a.journal[1].feeMicro++,
    (a) => a.journal[1].sizeMicro++,
    (a) => (a.journal[1].reference!.sizeMicro = 1),
    (a) => a.journal[1].reference!.at--,
    (a) => a.journal[1].reference!.priceMicro++,
    (a) => (a.journal[1].signal.at = a.book.start),
    (a) => a.journal[2].seq++,
    (a) => (a.journal[2].priceMicro = 0),
    (a) => a.journal[3].realizedMicro++,
    (a) => a.journal.reverse(),
    (a) => a.journal.pop(),
    (a) => a.history[0].cashMicro++,
    (a) => (a.history[0].equityMicro = 1),
    (a) => a.history[0].through--,
    (a) => a.history[0].pending++,
    (a) => a.history[0].fills--,
    (a) => a.book.rules.feeBps++,
    (a) => (a.book.rules.delaySeconds = 300),
    (a) => (a.book.rules.marketCapBps = 9999),
    (a) => (a.book.version = 'unknown' as typeof paperVersion),
    (a) => (a.book.status = 'limited'),
    (a) => a.book.updatedAt--,
    (a) => (a.book.ledger.pending[0].sizeMicro = 0),
  ]
  for (const change of examples) {
    const input = sample()
    change(input)
    assert.equal(reviewArchive(input).ok, false, change.toString())
  }
  for (const raw of [undefined, {}, [], null, 1, '', true, { ...sample(), simulated: false }])
    assert.equal(reviewArchive(raw).ok, false)
  assert.equal(reviewFile(Uint8Array.from([255, 23, 66])).ok, false)
})

test('CLI reads a local file, reports no address or balances and uses a failing exit code for an altered book', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'paper-check-'))
  t.after(() => rmSync(path, { force: true, recursive: true }))
  const file = join(path, 'report.json')
  const payload = sample()
  const run = () =>
    spawnSync(process.execPath, ['--import', 'tsx', 'scripts/v5-review.ts', file], { encoding: 'utf8' })
  writeFileSync(file, JSON.stringify(payload))
  const passed = run()
  assert.equal(passed.status, 0)
  assert.equal(JSON.parse(passed.stdout).ok, true)
  payload.journal[1].cashAfterMicro++
  writeFileSync(file, JSON.stringify(payload))
  const failed = run()
  assert.equal(failed.status, 1)
  assert.equal(JSON.parse(failed.stdout).code, 'CASH')
  assert.equal(JSON.parse(failed.stdout).line, 2)
  for (const output of [passed, failed]) {
    assert(!output.stdout.includes('0x'))
    assert(!output.stdout.includes('cashMicro'))
    assert(!output.stdout.includes(path))
  }
})
