// In-memory parser fixtures only. No network, public wallet, private key input,
// signed transaction bytes, RPC calls, published artifacts or writes.
import { encodeAbiParameters, hashTypedData, keccak256, parseSignature, toHex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { FastReceipt, Attestation } from '../../src/v32/model'
import { oracleProofAbi } from '../../src/v3/oracle'
import { fixtureFastPrices, fastMessage } from '../../scripts/v32-oracle'
import {
  createReport,
  nextCall,
  sequence,
  scope,
  record,
  expectedBalance,
  bankroll,
  ownerMint,
} from '../../scripts/v32-run/plan'

const original = Date.UTC(2026, 0, 1) / 1000
const btc = 5_000_000_000_000n,
  eth = 153_000_000_000n
const hash = (token: string) => keccak256(toHex('unit-test/' + token))

// Random unused signer and an expired, entirely fictional market. Build the
// validation fixture locally without using the public price writer or an RPC.
export async function createLabFixture() {
  const signer = privateKeyToAccount(generatePrivateKey())
  const data = createReport(
    '0x1111111111111111111111111111111111111111',
    '0x2222222222222222222222222222222222222222',
    signer.address,
    fixtureFastPrices(original - 180, [btc, eth]),
    original,
    original + 300,
  )
  const frames = [structuredClone(data)]
  const save = () => frames.push(structuredClone(data))
  let time = original
  for (const { kind, round } of sequence) {
    if (kind === 'grant' || kind === 'sell') {
      data.checks.blockedUnauthorized++
      save()
    }
    if (kind === 'settle') {
      const row = data.rounds[round - 1]
      const prices = fixtureFastPrices(row.closesAt, [
        btc + BigInt(round) * 20_000_000_000n,
        eth - BigInt(round) * 1_100_000_000n,
      ])
      const proof = async (i: 0 | 1): Promise<Attestation> => {
        const obs = prices[i]
        const message = fastMessage(scope(data, row), obs)
        const { r, s, yParity } = parseSignature(await signer.signTypedData(message))
        const [a, b, c] = obs.pricesE8.map((v) => BigInt(v))
        return {
          ...obs,
          digest: hashTypedData(message),
          proof: encodeAbiParameters(oracleProofAbi, [a, b, c, r, s, yParity === 0 ? 27 : 28]),
        }
      }
      row.proof = [await proof(0), await proof(1)]
      time = row.eligibleAt
      save()
    }
    const call = nextCall(data)
    const i = data.receipts.length
    const item: FastReceipt = {
      kind,
      round,
      hash: hash('tx' + i),
      from: call.from,
      to: call.to ?? null,
      created: kind === 'oracle' ? data.oracle : kind === 'deploy' ? data.market : null,
      block: String(5000 + 5 * i),
      blockHash: hash('block' + i),
      nonce: call.nonce,
      gasUsed: '251000',
      gasPrice: '1001000000',
      inputHash: keccak256(call.data),
      time: ++time,
    }
    record(data, item)
    save()
    if (kind === 'claim' || kind === 'revoke') {
      const supply = ownerMint + bankroll
      const owner = expectedBalance(data)
      data.ledger = {
        block: item.block,
        blockHash: item.blockHash,
        time,
        supplyMicro: String(supply),
        liquidityMicro: String(supply - owner),
        collateralMicro: '0',
        balancesMicro: String(owner),
        ownerMicro: String(owner),
        deltaMicro: '0',
        nonce: 3 * round + Number(kind === 'revoke'),
        revoked: kind === 'revoke',
      }
      save()
    }
  }
  data.status = 'passed'
  return { data, frames }
}
