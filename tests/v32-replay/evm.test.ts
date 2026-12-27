import assert from 'node:assert/strict'
import test from 'node:test'
import { execute } from '../../scripts/v32-replay/execute'
import { negatives } from '../../scripts/v32-replay/probes'
import { checkReport } from '../../scripts/v32-replay/report'

test(
  'accelerated standard bytecode signs, verifies receipts, blocks forbidden operations and drains every pool',
  { timeout: 90000 },
  async () => {
    const r = await execute('smoke')
    assert.equal(r.chainId, 31337)
    assert.equal(r.profile, 'standard')
    assert.equal(r.mode, 'smoke')
    assert.equal(r.markets, 8)
    assert.equal(r.settled, r.markets)
    assert(r.yes > 0 && r.no > 0)
    assert.equal(r.trades, 80)
    assert.equal(r.signed, 151)
    assert.equal(r.claims, 40)
    assert.equal(
      r.failed + r.duplicateClaims + r.duplicateTrades + r.duplicateSettlements + r.unauthorized,
      0,
    )
    assert.equal(r.deltaMicro, '0')
    assert.equal(r.residualMicro, '0')
    assert.deepEqual(r.rejected, negatives)
    assert.doesNotMatch(
      JSON.stringify(r),
      /(private|secret|cookie|http:|https:|wallet|rawTransaction|0x[\da-f]{65,})/i,
    )
    assert.throws(() => checkReport(r))
  },
)
