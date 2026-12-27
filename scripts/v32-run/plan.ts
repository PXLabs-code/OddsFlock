import assert from 'node:assert/strict'
import {
  getContractAddress,
  isAddress,
  keccak256,
  zeroAddress,
  encodeDeployData,
  encodeFunctionData,
  type Address,
  type Hex,
} from 'viem'
import {
  chainId,
  targetPrice,
  type Action,
  type FastReceipt,
  type FastReport,
  type FastRound,
} from '../../src/v32/model'
import {
  fastAbi,
  fastBytecode,
  fastRuntimeHash,
  oracleAbi,
  oracleBytecode,
  oracleRuntimeHash,
} from '../v32-contracts/artifacts'
import type { FastPrices, FastScope } from '../v32-oracle'

// A fixed experiment. No externally supplied destination, calldata, fees, value,
// transaction count, chain, reporter or key can be passed to the CLI.
export type Step = { kind: Action; round: number }
export const sequence: readonly Step[] = (
  [
    { kind: 'oracle', round: 0 },
    { kind: 'deploy', round: 1 },
    { kind: 'faucet', round: 1 },
    ...[1, 2, 3].flatMap((round) =>
      (['grant', 'buy', 'sell', 'settle', 'claim', round < 3 ? 'roll' : 'revoke'] as const).map(
        (kind) => ({ round, kind }),
      ),
    ),
  ] as Step[]
).map((s) => Object.freeze(s))
export const ownerMint = 10_000_000_000n
export const bankroll = 1_000_000_000_000n
export const buyAmount = 10_000_000n
export const sellAmount = 5_000_000n
export const mask = 1023n
export function pick(round: number) {
  return round === 2 ? 682 : 341
}
export const viaAgent = (kind: Action) => kind === 'buy' || kind === 'sell'
export const walletNonce = (round: number, kind: Action) =>
  BigInt(3 * (round - 1) + (kind === 'grant' ? 0 : kind === 'buy' ? 1 : kind === 'sell' ? 2 : 3))
export const now = () => Math.floor(Date.now() / 1000)

export function createReport(
  operator: Address,
  agent: Address,
  signer: Address,
  bootstrap: FastPrices,
  startedAt: number,
  firstClose: number,
): FastReport {
  assert(
    Number.isSafeInteger(startedAt) &&
      Number.isSafeInteger(firstClose) &&
      firstClose % 60 === 0 &&
      firstClose >= startedAt + 60 &&
      firstClose <= startedAt + 420,
  )
  const oracle = getContractAddress({ from: operator, nonce: 0n })
  const market = getContractAddress({ from: operator, nonce: 1n })
  const addresses = [operator, agent, signer, oracle, market]
  assert(
    addresses.every((a) => isAddress(a) && a !== zeroAddress) &&
      new Set(addresses.map((a) => a.toLowerCase())).size === 5,
  )
  return {
    format: 'predictx-fast/1',
    chainId,
    period: 300,
    observation: 60,
    delay: 30,
    lead: 60,
    poll: 5,
    status: 'running',
    startedAt,
    updatedAt: startedAt,
    firstClose,
    operator,
    agent,
    signer,
    oracle,
    market,
    oracleCodeHash: oracleRuntimeHash,
    marketCodeHash: fastRuntimeHash,
    bootstrap,
    rounds: [1, 2, 3].map((round) => {
      const closesAt = firstClose + (round - 1) * 300
      return {
        round,
        closesAt,
        eligibleAt: closesAt + 90,
        openedAt: null,
        settledAt: null,
        claimedAt: null,
        btcAnchorE8: null,
        ethAnchorE8: null,
        agentYesMask: pick(round),
        resultYesMask: null,
        proof: null,
        payoutMicro: null,
      }
    }),
    receipts: [],
    ledger: null,
    checks: {
      blockedUnauthorized: 0,
      duplicateSettlements: 0,
      duplicateClaims: 0,
      duplicateTrades: 0,
      unauthorized: 0,
      failed: 0,
      manualInterventions: 0,
    },
  }
}

export function scope(report: FastReport, round: FastRound): FastScope {
  return {
    chainId,
    oracle: report.oracle,
    market: report.market,
    signer: report.signer,
    round: round.round,
    closesAt: round.closesAt,
  }
}
export function outcome(r: FastRound) {
  assert(r.btcAnchorE8 && r.ethAnchorE8 && r.proof)
  let yes = 0,
    won = 0
  for (let i = 0; i < 10; i++) {
    const anchor = i < 5 ? r.btcAnchorE8 : r.ethAnchorE8
    const price = r.proof[i < 5 ? 0 : 1].priceE8
    if (BigInt(price) >= BigInt(targetPrice(anchor, i))) yes |= 1 << i
    if (((r.agentYesMask ^ yes) & (1 << i)) === 0) won++
  }
  return { yes, payout: BigInt(won) * 1_000_000n }
}
export function expectedBalance(report: FastReport) {
  let amount = ownerMint
  for (const receipt of report.receipts) {
    if (receipt.kind === 'buy') amount -= buyAmount
    if (receipt.kind === 'sell') amount += sellAmount
    if (receipt.kind === 'claim') amount += outcome(report.rounds[receipt.round - 1]).payout
  }
  return amount
}
export type Call = Step & { from: Address; nonce: number; data: Hex; to?: Address }
export function nextCall(report: FastReport): Call {
  const step = sequence[report.receipts.length]
  assert(step, 'Sequence complete')
  const { kind, round } = step
  const from = viaAgent(kind) ? report.agent : report.operator
  const base = { ...step, from, nonce: report.receipts.filter((tx) => tx.from === from).length }
  if (kind === 'oracle')
    return {
      ...base,
      data: encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [report.signer] }),
    }
  if (kind === 'deploy')
    return {
      ...base,
      data: encodeDeployData({
        abi: fastAbi,
        bytecode: fastBytecode,
        args: [
          report.oracle,
          BigInt(report.firstClose),
          BigInt(report.bootstrap[0].priceE8),
          BigInt(report.bootstrap[1].priceE8),
        ],
      }),
    }
  const r = BigInt(round)
  let data: Hex
  switch (kind) {
    case 'faucet':
      data = encodeFunctionData({ abi: fastAbi, functionName: 'faucet' })
      break
    case 'grant':
    case 'revoke':
      data = encodeFunctionData({
        abi: fastAbi,
        functionName: 'setAgent',
        args: [kind === 'grant' ? report.agent : zeroAddress, r, kind === 'grant' ? buyAmount : 0n],
      })
      break
    case 'buy':
    case 'sell':
      data = encodeFunctionData({
        abi: fastAbi,
        functionName: 'trade',
        args: [
          report.operator,
          r,
          mask,
          BigInt(pick(round)),
          kind === 'buy',
          kind === 'buy' ? 2n : 1n,
          walletNonce(round, kind),
        ],
      })
      break
    case 'settle': {
      const proof = report.rounds[round - 1].proof
      assert(proof, 'Price not signed')
      data = encodeFunctionData({
        abi: fastAbi,
        functionName: 'settle',
        args: [r, proof[0].proof, proof[1].proof],
      })
      break
    }
    case 'claim':
      data = encodeFunctionData({ abi: fastAbi, functionName: 'claim', args: [report.operator, r] })
      break
    case 'roll':
      data = encodeFunctionData({ abi: fastAbi, functionName: 'roll', args: [r] })
      break
    default:
      throw Error('Unknown action')
  }
  return { ...base, to: report.market, data }
}

export function record(report: FastReport, tx: FastReceipt) {
  const plan = nextCall(report)
  const { kind, round } = plan
  assert(
    report.status === 'running' &&
      tx.kind === kind &&
      tx.round === round &&
      tx.from === plan.from &&
      tx.nonce === plan.nonce,
  )
  assert.equal(tx.to, plan.to ?? null)
  assert.equal(tx.created, kind === 'oracle' ? report.oracle : kind === 'deploy' ? report.market : null)
  assert.equal(tx.inputHash, keccak256(plan.data))
  assert(!report.receipts.some((row) => row.hash === tx.hash))
  assert(
    Number.isSafeInteger(tx.time) && tx.time >= (report.receipts.at(-1)?.time ?? report.startedAt - 5),
  )
  assert(BigInt(tx.block) > BigInt(report.receipts.at(-1)?.block ?? 0))
  const r = report.rounds[round - 1]
  if (kind === 'deploy' || kind === 'roll') {
    const opened = kind === 'deploy' ? r : report.rounds[round]
    const anchors = kind === 'deploy' ? report.bootstrap : r.proof
    assert(!opened.openedAt && anchors && tx.time <= opened.closesAt - report.lead)
    if (kind === 'roll') assert(r.settledAt && r.claimedAt && r.closesAt + 300 === opened.closesAt)
    opened.openedAt = tx.time
    opened.btcAnchorE8 = anchors[0].priceE8
    opened.ethAnchorE8 = anchors[1].priceE8
  } else if (kind === 'settle') {
    assert(r.openedAt && !r.settledAt && r.proof && tx.time >= r.eligibleAt && tx.time < r.closesAt + 300)
    r.settledAt = tx.time
    r.resultYesMask = outcome(r).yes
  } else if (kind === 'claim') {
    assert(r.settledAt && !r.claimedAt)
    r.claimedAt = tx.time
    r.payoutMicro = String(outcome(r).payout)
  } else if (kind !== 'oracle' && kind !== 'revoke') {
    assert(r.openedAt && tx.time < r.closesAt)
  }
  report.receipts.push(tx)
  report.updatedAt = tx.time
}
