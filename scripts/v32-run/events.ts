import assert from 'node:assert/strict'
import { decodeEventLog, keccak256, stringToHex, zeroAddress, type Log } from 'viem'
import { fastAbi } from '../v32-contracts/artifacts'
import { targetPrice, type FastReceipt, type FastReport } from '../../src/v32/model'
import { ownerMint, buyAmount, sellAmount, mask, walletNonce, outcome } from './plan'

// Do not count submitted requests. Match every topic and decoded log against
// the planned operation and independently recompute each strike and outcome.
export function checkEvents(report: FastReport, tx: FastReceipt, logs: readonly Log[]) {
  const { kind, round } = tx
  const r = report.rounds[round - 1]
  const owner = report.operator
  const expected: Array<[string, Record<string, unknown>]> = []
  const n = BigInt(round)
  switch (kind) {
    case 'oracle':
      break
    case 'deploy':
    case 'roll': {
      const group = report.rounds[kind === 'deploy' ? 0 : round]
      const rn = BigInt(group.round),
        closesAt = BigInt(group.closesAt)
      const a = group.btcAnchorE8,
        b = group.ethAnchorE8
      assert(a && b)
      expected.push([
        'RoundOpened',
        { round: rn, closesAt, btcAnchorE8: BigInt(a), ethAnchorE8: BigInt(b) },
      ])
      for (let i = 0; i < 10; i++) {
        expected.push([
          'MarketCreated',
          {
            round: rn,
            index: BigInt(i),
            asset: stringToHex(i < 5 ? 'BTC' : 'ETH', { size: 32 }),
            targetE8: BigInt(targetPrice(i < 5 ? a : b, i)),
            closesAt,
          },
        ])
      }
      break
    }
    case 'faucet':
      expected.push(['Faucet', { owner, amountMicro: ownerMint }])
      break
    case 'grant':
    case 'revoke':
      expected.push([
        'AgentSet',
        {
          owner,
          agent: kind === 'grant' ? report.agent : zeroAddress,
          round: n,
          capMicro: kind === 'grant' ? buyAmount : 0n,
          nonce: walletNonce(round, kind),
        },
      ])
      break
    case 'buy':
    case 'sell': {
      const buy = kind === 'buy'
      expected.push([
        'Traded',
        {
          owner,
          actor: report.agent,
          round: n,
          mask,
          yesMask: BigInt(r.agentYesMask),
          buy,
          shares: buy ? 2n : 1n,
          amountMicro: buy ? buyAmount : sellAmount,
          nonce: walletNonce(round, kind),
        },
      ])
      break
    }
    case 'settle': {
      assert(r.proof)
      const [btc, eth] = r.proof
      const { yes } = outcome(r)
      for (let i = 0; i < 10; i++) {
        expected.push([
          'Resolved',
          {
            round: n,
            index: BigInt(i),
            priceE8: BigInt(i < 5 ? btc.priceE8 : eth.priceE8),
            result: yes & (1 << i) ? 1n : 2n,
          },
        ])
      }
      expected.push([
        'RoundSettled',
        {
          round: n,
          btcPriceE8: BigInt(btc.priceE8),
          ethPriceE8: BigInt(eth.priceE8),
          yesMask: BigInt(yes),
          btcProofHash: keccak256(btc.proof),
          ethProofHash: keccak256(eth.proof),
        },
      ])
      break
    }
    case 'claim':
      expected.push([
        'Claimed',
        { owner, round: n, payoutMicro: outcome(r).payout, releasedMicro: 10_000_000n },
      ])
      break
  }
  assert.equal(logs.length, expected.length)
  for (const [i, log] of logs.entries()) {
    assert(!log.removed && log.address.toLowerCase() === report.market.toLowerCase())
    assert(
      log.transactionHash === tx.hash &&
        log.blockHash === tx.blockHash &&
        String(log.blockNumber) === tx.block,
    )
    const event = decodeEventLog({ abi: fastAbi, topics: log.topics, data: log.data, strict: true })
    assert.deepEqual([event.eventName, event.args], expected[i])
  }
}
