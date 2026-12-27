import assert from 'node:assert/strict'
import { isHash } from 'viem'
import { type FastReport, type FastReceipt } from '../../src/v32/model'
import { parseLab } from '../../src/v32/validate'
import { verifyFastPrices } from '../v32-oracle'
import { observation } from '../v32-oracle/observation'
import {
  assertIdentity,
  beforeGrant,
  checkBalance,
  checkForExtraTransactions,
  inspectPending,
} from './chain'
import {
  bankroll,
  createReport,
  expectedBalance,
  nextCall,
  ownerMint,
  record,
  sequence,
  scope,
} from './plan'
import { pendingFor, safeRead, limits } from './safety'
import { progress } from '../v31-launch/network'

function validateBootstrap(input: FastReport) {
  const { bootstrap, startedAt, firstClose } = input
  assert(Array.isArray(bootstrap) && bootstrap.length === 2)
  const t = bootstrap[0].closesAt
  assert(t % 60 === 0 && t + 90 <= startedAt && startedAt - t <= 360)
  assert(firstClose - startedAt >= 300 && firstClose - startedAt < 360)
  for (const [i, value] of bootstrap.entries()) {
    assert(value.fetchedAt <= startedAt)
    assert.deepEqual(observation(value, i === 0 ? 'BTC' : 'ETH', t), value)
  }
}
function validateRow(tx: FastReceipt) {
  assert(
    isHash(tx.hash) && isHash(tx.blockHash) && isHash(tx.inputHash) && /^[1-9]\d{0,15}$/.test(tx.block),
  )
  for (const key of ['gasUsed', 'gasPrice'] as const) assert(/^[1-9]\d{0,15}$/.test(tx[key]))
  assert(BigInt(tx.gasPrice) <= limits.gasPrice && BigInt(tx.gasUsed) <= limits.gas)
}
// Reconstruct all public fields from the ABI, signed observations, real
// inclusion blocks and contract state. Unrecognized fields fail the equality
// check. The RPC is pinned in the read client, never selected by the report.
export async function rebuild(input: FastReport, online: boolean) {
  // Online verification reconstructs receipts and balances from pinned RPC
  // calls. Offline replay has no second source for fields such as block hashes.
  // Reject unrecognized nested metadata before accepting any local input.
  if (!online) parseLab({ format: 'predictx-lab/1', fast: input, local: null })
  assert(
    input.format === 'predictx-fast/1' &&
      input.chainId === 84538453 &&
      input.receipts.length === sequence.length &&
      input.rounds.length === 3,
  )
  validateBootstrap(input)
  const { operator, agent, signer, startedAt, firstClose, bootstrap } = input
  let r = createReport(operator, agent, signer, bootstrap, startedAt, firstClose)
  assert(
    r.oracle === input.oracle &&
      r.market === input.market &&
      r.marketCodeHash === input.marketCodeHash &&
      r.oracleCodeHash === input.oracleCodeHash,
  )
  let gas = 0n
  for (const tx of input.receipts) {
    validateRow(tx)
    gas += BigInt(tx.gasUsed) * BigInt(tx.gasPrice)
    assert(gas <= limits.cost)
    const step = sequence[r.receipts.length]
    assert(step.kind === tx.kind && step.round === tx.round)
    if (step.kind === 'settle') {
      const n = step.round - 1
      const rows = input.rounds[n].proof
      assert(rows)
      const round = r.rounds[n]
      round.proof = await verifyFastPrices(scope(r, round), rows)
      assert(round.proof.every((v) => v.fetchedAt <= tx.time + 5 && v.fetchedAt <= round.closesAt + 210))
    }
    const call = nextCall(r)
    if (online) {
      await beforeGrant(r, call)
      r = await safeRead('independent receipt ' + tx.kind, () =>
        inspectPending(r, pendingFor(call, tx.hash)),
      )
      assert.deepEqual(r.receipts.at(-1), tx)
      if (call.kind === 'claim') progress({ event: 'audit_round', round: call.round, settled: 10 })
    } else {
      if (call.kind === 'grant' || call.kind === 'sell') r.checks.blockedUnauthorized++
      record(r, tx)
    }
  }
  const end = r.receipts.at(-1)!
  if (online) {
    await safeRead('code and complete nonce sequence', async () => {
      await assertIdentity(r, BigInt(end.block))
      await checkForExtraTransactions(r)
    })
    r.ledger = await safeRead('validate final balances', () =>
      checkBalance(r, BigInt(end.block), end.blockHash, true),
    )
  } else {
    const supply = bankroll + ownerMint
    const owner = expectedBalance(r)
    assert(end.kind === 'revoke' && end.round === 3 && owner >= 0n && owner <= supply)
    r.ledger = {
      block: end.block,
      blockHash: end.blockHash,
      time: end.time,
      supplyMicro: String(supply),
      liquidityMicro: String(supply - owner),
      collateralMicro: '0',
      balancesMicro: String(owner),
      ownerMicro: String(owner),
      deltaMicro: '0',
      nonce: r.receipts.filter(
        (tx) => tx.kind === 'grant' || tx.kind === 'buy' || tx.kind === 'sell' || tx.kind === 'revoke',
      ).length,
      revoked: true,
    }
    assert.deepEqual(r.ledger, input.ledger)
  }
  const sheet = r.ledger
  assert(
    sheet &&
      sheet.block === end.block &&
      sheet.blockHash === end.blockHash &&
      sheet.time === end.time &&
      sheet.revoked &&
      sheet.deltaMicro === '0' &&
      sheet.collateralMicro === '0' &&
      r.checks.blockedUnauthorized === 6,
  )
  r.status = 'passed'
  return r
}

export async function audit(input: FastReport, online = true) {
  assert(input.status === 'passed')
  const result = await rebuild(input, online)
  assert.deepEqual(result, input)
  return result
}
