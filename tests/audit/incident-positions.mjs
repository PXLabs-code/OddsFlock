// Optional offline protocol conformance check. See docs/reconciliation/public-recovery.md.
// Use the published Gnosis helper verbatim from an isolated, pinned npm package.
// Nothing here connects to a chain, supplies an execution or issues an assessment.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { candidates, positionParts } from '../../src/features/reconciliation/polygon.ts'
import { loadObservations, verifyObservations } from '../../scripts/public-acceptance/observations.ts'

assert.deepEqual(process.argv.slice(2), ['--isolated'])
const observations = loadObservations()
verifyObservations(observations)
const dir = new URL('../../.px-lab/position-check/', import.meta.url)
const local = createRequire(new URL('package.json', dir))
const helper = readFileSync(new URL('public-id-helpers.cjs', dir))
const hash = (b) => createHash('sha256').update(b).digest('hex')
const digest = hash(helper)
assert.equal(digest, 'be19795681827c0ad352b6c93377d1c39119f86ba4cb16535025e1426e3b88d5')
assert.equal(
  hash(helper.toString('utf8').replaceAll('\r\n', '\n')),
  '989f94365afbbbbd1c1d99e906f4a6581eefdadfbdfdbd5119d6da59d7e20638',
)
assert.equal(local('./node_modules/web3-utils/package.json').version, '1.10.4')
const { getCollectionId, getPositionId } = local('./public-id-helpers.cjs')(
  local('./node_modules/web3-utils'),
)

// Polymarket/neg-risk-ctf-adapter @ f78b35b, addresses.json (Polygon).
const collateral = {
  standard: candidates['USDC.e'],
  wrapped: '0x3a3bd7bb9528e159577f7c2e685cc81a765002e2',
}
function derive(condition, kind, indexSet) {
  const collection = getCollectionId(condition, indexSet)
  const id = getPositionId(collateral[kind], collection)
  return { kind, indexSet, collection, id }
}

// Known answers from Polymarket/polymarket-subgraph @ 7a92ba0,
// tests/getPositionId.test.ts. These four controls are unrelated to this wallet.
for (const [kind, condition, answers] of [
  [
    'standard',
    '0xfc690d5069b296bb9278af0cba42c02666e0999e4a4009ed97ea4a885f045457',
    [
      '73716170047628147940237270507900673332129573201293655532643868111690843426372',
      '2890213445014127424511466931609154310536269586265875141655148162320150952197',
    ],
  ],
  [
    'wrapped',
    '0xbf5ba08b3a0c4dd741f00759282e38e9bfa9ad59aa623ed13d26a8786c1e5afc',
    [
      '84121562275746951169805992721206824933074826856805500029198362509460400440947',
      '6492254133524731704185750998715576231739345323060925006131340263114065023619',
    ],
  ],
]) {
  for (const [i, expected] of answers.entries())
    assert.equal(BigInt(derive(condition, kind, i + 1).id).toString(), expected)
}
const {
  completeRows: [one, two],
  incompleteCondition,
  incompleteRowId,
} = observations.incident.activity[0]
// Polymarket/polymarket-v2-external @ 741f8bb, Ids.sol and NegRiskModule.sol.
// The outcome suffix is distinct from the legacy CTF index set below.
const parts = positionParts(one.token)
assert.deepEqual([parts.module, parts.arity, parts.conditionIndex, parts.outcome], [2, 128, 1, 1])
assert.equal(parts.condition, one.condition)
assert.equal(one.outcome, 'No')
assert.equal(two.outcome, 'Yes')
const third = { token: incompleteRowId.split('/')[1], condition: incompleteCondition }
const legacy = [two, third].map((row, i) => {
  const options = Object.keys(collateral).flatMap((kind) =>
    [1, 2].map((index) => derive(row.condition, kind, index)),
  )
  const matches = options.filter((item) => BigInt(item.id).toString() === row.token)
  assert.equal(matches.length, 1)
  const [selected] = matches
  assert.equal(selected.kind, 'wrapped')
  assert.equal(selected.indexSet, i + 1)
  return {
    row: i + 2,
    ...selected,
    convention: selected.indexSet === 1 ? 'Yes' : 'No',
    observedLabel: row.outcome ?? null,
  }
})

console.log(
  JSON.stringify(
    {
      scope: 'PUBLIC_ID_COMPATIBILITY_ONLY',
      controls: 4,
      helperSha256: digest,
      collateral,
      structured: { row: 1, ...parts, observedLabel: one.outcome },
      legacy,
      receipts: 0,
      thirdReportedMicro: null,
      decision: 'D',
      eligible: false,
      profit: null,
    },
    null,
    2,
  ),
)
