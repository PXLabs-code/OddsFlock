// Pure consistency checks for untrusted JSON in SSR and browsers. No request,
// signer, transaction submission or deployment bytecode is needed here.
// These checks do not prove inclusion or signer identity. The release verifier
// separately recovers the oracle signer and verifies receipts against the RPC.
import {
  encodeFunctionData,
  getAddress,
  getContractAddress,
  hashTypedData,
  keccak256,
  parseAbi,
  stringToHex,
} from 'viem/utils'
import pinnedLocal from '../../docs/evidence/v32-local.json'
import {
  chainId,
  targetPrice,
  type Action,
  type Attestation,
  type BalanceSheet,
  type FastReceipt,
  type FastReport,
  type FastRound,
  type Hex,
  type LabReport,
  type LiveCheck,
  type LocalStats,
  type Observation,
} from './model'

const emptyAddress = '0x0000000000000000000000000000000000000000'
const ownerMint = 10_000_000_000n
const total = 1_000_000_000_000n + ownerMint
const schedule: Action[] = [
  'oracle',
  'deploy',
  'faucet',
  'grant',
  'buy',
  'sell',
  'settle',
  'claim',
  'roll',
  'grant',
  'buy',
  'sell',
  'settle',
  'claim',
  'roll',
  'grant',
  'buy',
  'sell',
  'settle',
  'claim',
  'revoke',
]
const abi = parseAbi([
  'function faucet()',
  'function setAgent(address,uint256,uint256)',
  'function trade(address,uint256,uint256,uint256,bool,uint256,uint256)',
  'function settle(uint256,bytes,bytes)',
  'function claim(address,uint256)',
  'function roll(uint256)',
])
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('INVALID_LAB_REPORT')
}
// Only plain JSON fields, including exact arrays. Reject unknown metadata,
// sparse lists, getter fields, symbols and inherited replacements.
function field(o: object, key: string) {
  const d = Object.getOwnPropertyDescriptor(o, key)
  check(d?.enumerable && 'value' in d)
}
function fields(o: unknown, names: string) {
  check(o && typeof o === 'object' && !Array.isArray(o))
  const keys = names.split(' ')
  const proto = Object.getPrototypeOf(o)
  check((proto === Object.prototype || proto === null) && Reflect.ownKeys(o).length === keys.length)
  for (const name of keys) field(o, name)
}
function list(o: unknown, n: number) {
  check(Array.isArray(o) && Object.getPrototypeOf(o) === Array.prototype && o.length === n)
  check(Reflect.ownKeys(o).length === n + 1)
  for (let i = 0; i < n; i++) field(o, String(i))
}
function timestamp(t: number) {
  check(Number.isSafeInteger(t) && t > 0 && t < 253402300000)
}
function positive(s: string, max = 16) {
  check(typeof s === 'string' && s.length <= max && /^[1-9][0-9]*$/.test(s))
  return BigInt(s)
}
function hash(x: unknown) {
  check(typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x) && !/^0x0+$/.test(x))
}
// Local replay measurements are a release artifact. Compare every field,
// independent of object property order, then reconcile the published totals.
function same(actual: unknown, expected: unknown) {
  if (Array.isArray(expected)) {
    list(actual, expected.length)
    expected.forEach((v, i) => same((actual as unknown[])[i], v))
  } else if (expected && typeof expected === 'object') {
    fields(actual, Object.keys(expected).join(' '))
    for (const [k, v] of Object.entries(expected)) same((actual as Record<string, unknown>)[k], v)
  } else check(Object.is(actual, expected))
}
function local(data: LocalStats) {
  same(data, pinnedLocal)
  check(
    data.status === 'passed' &&
      data.profile === 'standard' &&
      data.mode === 'full' &&
      data.chainId === 31337,
  )
  check(data.markets >= 1000 && data.agents >= 50 && data.trades >= 10000)
  check(
    data.markets === data.settled &&
      data.first + data.shared === data.settled &&
      data.yes + data.no === data.settled,
  )
  check(data.buys === data.sells && data.buys === data.claims && data.buys + data.sells === data.trades)
  check(data.ordersPerAgent * data.agents === data.trades)
  check(data.signed === data.deployments + data.faucets + data.trades + data.claims + data.settled)
  check(
    data.failed === 0 &&
      data.unauthorized === 0 &&
      data.duplicateClaims === 0 &&
      data.duplicateSettlements === 0 &&
      data.duplicateTrades === 0,
  )
  check(data.residualMicro === '0' && data.deltaMicro === '0')
  const circulating = BigInt(data.circulatingMicro)
  check(BigInt(data.issuedMicro) - BigInt(data.burnedMicro) === circulating)
  check(BigInt(data.costMicro) + BigInt(data.proceedsMicro) === BigInt(data.volumeMicro))
  check(
    BigInt(data.faucets) * ownerMint -
      BigInt(data.costMicro) +
      BigInt(data.proceedsMicro) +
      BigInt(data.payoutMicro) ===
      circulating,
  )
}
function price(row: Observation, which: number, close: number, signed: boolean, latest: number) {
  fields(row, 'asset closesAt observedAt pricesE8 priceE8 fetchedAt' + (signed ? ' proof digest' : ''))
  check(
    row.asset === (which === 0 ? 'BTC' : 'ETH') &&
      row.closesAt === close &&
      row.observedAt === close + 60,
  )
  timestamp(row.fetchedAt)
  check(row.fetchedAt >= close + 90 && row.fetchedAt <= latest)
  list(row.pricesE8, 3)
  const [low, median, high] = row.pricesE8
    .map((v) => positive(v, 21))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  check(
    low >= 10_000n && high <= 10n ** 20n && (high - low) * 100n <= low && row.priceE8 === String(median),
  )
}
function attestation(data: FastReport, round: FastRound, row: Attestation, i: number) {
  price(
    row,
    i,
    round.closesAt,
    true,
    Math.min(round.closesAt + 210, (round.settledAt ?? round.closesAt + 210) + 5),
  )
  hash(row.digest)
  check(typeof row.proof === 'string' && /^0x[0-9a-f]{384}$/.test(row.proof))
  const word = (i: number) => BigInt('0x' + row.proof.slice(2 + i * 64, 66 + i * 64))
  check(row.pricesE8.every((p, j) => String(word(j)) === p))
  check(word(3) > 0n && word(4) > 0n && (word(5) === 27n || word(5) === 28n))
  // Bind the displayed digest to terms and all three decoded observations.
  const digest = hashTypedData({
    domain: { name: 'PredictX Fast Oracle', version: '3.2', chainId, verifyingContract: data.oracle },
    primaryType: 'FastObservation',
    types: {
      FastObservation: [
        { name: 'market', type: 'address' },
        { name: 'round', type: 'uint256' },
        { name: 'asset', type: 'bytes32' },
        { name: 'closesAt', type: 'uint256' },
        { name: 'observedAt', type: 'uint256' },
        { name: 'coinbaseE8', type: 'uint256' },
        { name: 'bitstampE8', type: 'uint256' },
        { name: 'cryptoE8', type: 'uint256' },
      ],
    },
    message: {
      market: data.market,
      round: BigInt(round.round),
      asset: stringToHex(row.asset, { size: 32 }),
      closesAt: BigInt(row.closesAt),
      observedAt: BigInt(row.observedAt),
      coinbaseE8: word(0),
      bitstampE8: word(1),
      cryptoE8: word(2),
    },
  })
  check(row.digest === digest)
}
function checkRound(data: FastReport, row: FastRound, index: number) {
  fields(
    row,
    'round closesAt eligibleAt openedAt settledAt claimedAt btcAnchorE8 ethAnchorE8 agentYesMask resultYesMask proof payoutMicro',
  )
  const n = index + 1,
    start = 3 + 6 * index
  const open = data.receipts[index === 0 ? 1 : start - 1],
    settle = data.receipts[start + 3],
    claim = data.receipts[start + 4]
  check(
    row.round === n &&
      row.closesAt === data.firstClose + index * 300 &&
      row.eligibleAt === row.closesAt + 90,
  )
  check(
    row.openedAt === (open?.time ?? null) &&
      row.settledAt === (settle?.time ?? null) &&
      row.claimedAt === (claim?.time ?? null),
  )
  const anchors = index === 0 ? data.bootstrap : data.rounds[index - 1].proof
  check(
    row.btcAnchorE8 === (open ? anchors?.[0].priceE8 : null) &&
      row.ethAnchorE8 === (open ? anchors?.[1].priceE8 : null),
  )
  check(row.agentYesMask === (index === 1 ? 682 : 341))
  if (open) check(anchors && open.time <= row.closesAt - 60)
  if (!settle) check(row.resultYesMask === null)
  if (!claim) check(row.payoutMicro === null)
  if (row.proof === null) {
    check(!settle)
    return
  }
  // The signed pair can be saved after the sell while its transaction is pending.
  check(open && data.receipts[start + 2] && row.btcAnchorE8 && row.ethAnchorE8)
  list(row.proof, 2)
  row.proof.forEach((v, i) => attestation(data, row, v, i))
  check(row.proof[0].fetchedAt === row.proof[1].fetchedAt)
  if (!settle) return
  check(settle.time >= row.eligibleAt && settle.time < row.closesAt + 300)
  let yes = 0,
    wins = 0
  for (let i = 0; i < 10; i++) {
    const threshold = targetPrice(i < 5 ? row.btcAnchorE8 : row.ethAnchorE8, i)
    const winner = BigInt(row.proof[i < 5 ? 0 : 1].priceE8) >= BigInt(threshold)
    if (winner) yes |= 1 << i
    if (winner === Boolean(row.agentYesMask & (1 << i))) wins++
  }
  check(row.resultYesMask === yes)
  if (claim) check(row.payoutMicro === String(wins * 1_000_000))
}
function input(data: FastReport, tx: FastReceipt) {
  const round = BigInt(tx.round),
    kind = tx.kind
  const r = data.rounds[tx.round - 1]
  const nonce = (round - 1n) * 3n
  switch (kind) {
    case 'faucet':
      return encodeFunctionData({ abi, functionName: 'faucet' })
    case 'grant':
    case 'revoke':
      return encodeFunctionData({
        abi,
        functionName: 'setAgent',
        args: [kind === 'grant' ? data.agent : emptyAddress, round, kind === 'grant' ? 10_000_000n : 0n],
      })
    case 'buy':
    case 'sell': {
      const buy = kind === 'buy'
      return encodeFunctionData({
        abi,
        functionName: 'trade',
        args: [
          data.operator,
          round,
          1023n,
          BigInt(r.agentYesMask),
          buy,
          buy ? 2n : 1n,
          nonce + (buy ? 1n : 2n),
        ],
      })
    }
    case 'settle':
      check(r.proof)
      return encodeFunctionData({
        abi,
        functionName: 'settle',
        args: [round, r.proof[0].proof, r.proof[1].proof],
      })
    case 'claim':
      return encodeFunctionData({ abi, functionName: 'claim', args: [data.operator, round] })
    case 'roll':
      return encodeFunctionData({ abi, functionName: 'roll', args: [round] })
    default:
      throw Error('INVALID_LAB_REPORT')
  }
}

// Ledger snapshots are persisted only after a claim or revocation. A live
// journal can still contain the prior snapshot between receipt and readback.
function balance(tx: FastReceipt, owner: bigint): BalanceSheet {
  return {
    block: tx.block,
    blockHash: tx.blockHash,
    time: tx.time,
    supplyMicro: String(total),
    liquidityMicro: String(total - owner),
    collateralMicro: '0',
    balancesMicro: String(owner),
    ownerMicro: String(owner),
    deltaMicro: '0',
    nonce: 3 * tx.round + Number(tx.kind === 'revoke'),
    revoked: tx.kind === 'revoke',
  }
}
function fast(data: FastReport) {
  fields(
    data,
    'format chainId period observation delay lead poll status startedAt updatedAt firstClose operator agent signer oracle market oracleCodeHash marketCodeHash bootstrap rounds receipts ledger checks',
  )
  check(
    data.format === 'predictx-fast/1' &&
      data.chainId === chainId &&
      data.period === 300 &&
      data.observation === 60 &&
      data.delay === 30 &&
      data.lead === 60 &&
      data.poll === 5,
  )
  const passed = data.status === 'passed'
  check(passed || data.status === 'running' || data.status === 'stopped')
  timestamp(data.startedAt)
  timestamp(data.updatedAt)
  timestamp(data.firstClose)
  check(data.firstClose === Math.ceil((data.startedAt + 300) / 60) * 60)
  const addresses = [data.operator, data.agent, data.signer, data.oracle, data.market]
  check(new Set(addresses).size === 5)
  for (const a of addresses)
    check(typeof a === 'string' && a.length === 42 && a !== emptyAddress && a === getAddress(a))
  check(
    data.oracle === getContractAddress({ from: data.operator, nonce: 0n }) &&
      data.market === getContractAddress({ from: data.operator, nonce: 1n }),
  )
  check(data.oracleCodeHash === '0x644e8e65bade7a77bd252f169e8e8d7fd7e28f5320aaee75cef4c22d2c9dd561')
  check(data.marketCodeHash === '0xd66ed0281ca868b46d5c17e3df28fa806a4fec7a64b6252fba0c162d4dd5f9fc')
  list(data.bootstrap, 2)
  fields(data.bootstrap[0], 'asset closesAt observedAt pricesE8 priceE8 fetchedAt')
  const at = data.bootstrap[0].closesAt
  timestamp(at)
  check(at % 60 === 0 && data.startedAt - at >= 90 && data.startedAt - at <= 360)
  data.bootstrap.forEach((row, i) => price(row, i, at, false, data.startedAt))
  check(data.bootstrap[0].fetchedAt === data.bootstrap[1].fetchedAt)
  list(data.rounds, 3)
  const receipts = data.receipts
  check(Array.isArray(receipts) && receipts.length <= 21 && (!passed || receipts.length === 21))
  list(receipts, receipts.length)
  for (const tx of receipts) {
    fields(tx, 'kind round hash from to created block blockHash nonce gasUsed gasPrice inputHash time')
    timestamp(tx.time)
  }
  data.rounds.forEach((row, i) => checkRound(data, row, i))
  const hashes = new Set<Hex>(),
    blocks = new Set<Hex>()
  let ownerNonce = 0,
    agentNonce = 0,
    blocked = 0,
    spent = 0n,
    lastBlock = 0n,
    owner = ownerMint
  let previous: BalanceSheet | null = null,
    latest: BalanceSheet | null = null
  for (const [i, tx] of receipts.entries()) {
    const kind = schedule[i]
    const round = i === 0 ? 0 : i < 3 ? 1 : 1 + Math.floor((i - 3) / 6)
    check(tx.kind === kind && tx.round === round)
    const agent = kind === 'buy' || kind === 'sell'
    check(
      tx.from === (agent ? data.agent : data.operator) &&
        tx.nonce === (agent ? agentNonce++ : ownerNonce++),
    )
    check(
      tx.created === (i === 0 ? data.oracle : i === 1 ? data.market : null) &&
        tx.to === (i < 2 ? null : data.market),
    )
    hash(tx.hash)
    hash(tx.blockHash)
    hash(tx.inputHash)
    check(!hashes.has(tx.hash) && !blocks.has(tx.blockHash))
    hashes.add(tx.hash)
    blocks.add(tx.blockHash)
    const block = positive(tx.block)
    check(block > lastBlock)
    lastBlock = block
    check(tx.time >= (receipts[i - 1]?.time ?? data.startedAt - 5) && tx.time < data.firstClose + 900)
    const units = positive(tx.gasUsed),
      rate = positive(tx.gasPrice)
    check(units >= 21000n && units <= 6_000_000n && rate <= 4_000_000_000n)
    spent += units * rate
    check(spent <= 45_000_000_000_000_000n)
    if (i >= 2) check(tx.inputHash === keccak256(input(data, tx)))
    if (kind === 'grant' || kind === 'buy' || kind === 'sell' || kind === 'faucet')
      check(tx.time < data.rounds[round - 1].closesAt)
    if (kind === 'grant' || kind === 'sell') blocked++
    if (kind === 'buy') owner -= 10_000_000n
    if (kind === 'sell') owner += 5_000_000n
    if (kind === 'claim') owner += BigInt(data.rounds[round - 1].payoutMicro!)
    if (kind === 'claim' || kind === 'revoke') {
      previous = latest
      latest = balance(tx, owner)
    }
  }
  check(data.updatedAt === (receipts.at(-1)?.time ?? data.startedAt))
  if (data.ledger !== null) {
    check(latest)
    fields(data.ledger, Object.keys(latest).join(' '))
  }
  if (
    !passed &&
    latest &&
    latest.block === receipts.at(-1)?.block &&
    (data.ledger?.block ?? null) === (previous?.block ?? null)
  )
    latest = previous
  same(data.ledger, latest)
  const checks = data.checks
  fields(
    checks,
    'blockedUnauthorized duplicateSettlements duplicateClaims duplicateTrades unauthorized failed manualInterventions',
  )
  const next = schedule[receipts.length]
  check(
    checks.blockedUnauthorized === blocked ||
      (!passed && (next === 'grant' || next === 'sell') && checks.blockedUnauthorized === blocked + 1),
  )
  check(
    checks.duplicateSettlements === 0 &&
      checks.duplicateClaims === 0 &&
      checks.duplicateTrades === 0 &&
      checks.unauthorized === 0 &&
      checks.failed === 0 &&
      checks.manualInterventions === 0,
  )
}

export function parseLab(value: unknown): LabReport {
  try {
    fields(value, 'format fast local')
    const data = value as LabReport
    check(data.format === 'predictx-lab/1')
    if (data.local !== null) local(data.local)
    if (data.fast !== null) fast(data.fast)
    return data
  } catch {
    throw Error('INVALID_LAB_REPORT')
  }
}

export function parseLive(value: unknown, report: FastReport): LiveCheck {
  try {
    fields(value, 'format market block time verified settled deltaMicro')
    const d = value as LiveCheck
    fast(report)
    check(report.status === 'passed')
    const last = report.receipts[20]
    check(
      d.format === 'predictx-fast-check/1' &&
        d.market === report.market &&
        d.verified === true &&
        d.settled === 30 &&
        d.deltaMicro === '0',
    )
    timestamp(d.time)
    check(positive(d.block) >= positive(last.block) && d.time >= last.time)
    if (d.block === last.block) check(d.time === last.time)
    return d
  } catch {
    throw Error('INVALID_LIVE_CHECK')
  }
}
