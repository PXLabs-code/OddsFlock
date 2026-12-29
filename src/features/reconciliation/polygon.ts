import { address, atoms, hash, integer, requireFact } from './amount'
import {
  isCash,
  isToken,
  type Block,
  type Entry,
  type Order,
  type RawMovement,
  type Receipt,
} from './model'

// Discovery hints only. See docs/reconciliation/sources.md for the exact
// official revisions. None of these supply chain attestation on their own.
export const candidates = {
  pUSD: '0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb',
  'USDC.e': '0x2791bca1f2de4661ed88a30c99a7a9449aa84174',
  USDC: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
  ctf: '0x4d97dcd97ec945f40cf65f87097ace5ea0476045',
  v1: '0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e',
  negV1: '0xc5d563a36ae78145c45a50134d48a1215220f80a',
  v2: '0xe111180000d2663c0091e4f400237545b87b996b',
  negV2: '0xe2222d279d744050d28e00520010520000310f59',
  v3: '0xe3333700ca9d93003f00f0f71f8515005f6c00aa',
  manager: '0x006f54f7f9a22e0000cc2ab60031000000ae9fef',
  router: '0x12121212006e4cd160d18e3f00711da5c3372600',
  binaryModule: '0x1000008dd9001b968442c1000017eae6e0da00ba',
  negRiskModule: '0x200000900045e3b6259600682756002200028933',
  comboModule: '0x30000034706c7d8e12009dab006be20000c031a8',
  autoRedeemer: '0xa1200000d0002264c9a1698e001292d00e1b00af',
  onramp: '0x93070a847efef7f70739046a929d47a521f5b8ee',
  offramp: '0x2957922eb93258b93368531d39facca3b4dc5854',
  permissionedRamp: '0xebc2459ec962869ca4c0bd1e06368272732bcb08',
  currentCollateralAdapter: '0xada100db00ca00073811820692005400218fce1f',
  currentNegCollateralAdapter: '0xada2005600dec949baf300f4c6120000bdb6eaab',
  feeModule: '0xe3f18acc55091e2c48d883fc8c8413319d4ab7b0',
  negFeeModule: '0xb768891e3130f6df18214ac804d4db76c2c37730',
  legacyNegFeeModule: '0x78769d50be1763ed1ca0d5e878d93f05aabff29e',
  adapter: '0xd91e80cf2e7be2e162c6513ced06f1dd0da35296',
  collateralAdapter: '0xada100874d00e3331d00f2007a9c336a65009718',
  negCollateralAdapter: '0xada200001000ef00d07553cee7006808f895c6f1',
} as const
export const topics = {
  registered: '0x0da49435dfd3b856758ee0b1a2500f1e8062fed24dd654594af9fa163cc5bcb4',
  migrated: '0xe8d329e97d555e1e9d0da49d3b12d41a966458eee02ff4c869e54c6711d7c80b',
  migrationResolved: '0xf87100968b0fe70751acf87590ffac515231c5b999cba36e6820c7d312dcc8af',
  eventPrepared: '0x9bdf886b29ff2e03765aa003845c79f3700b39f9628db119aeeaac5d0fd73306',
  resolvedV3: '0xe560c1a2847d4cf2e66de11fe592605556989449f38cc3ab96e2e287daa68caa',
  reportedV3: '0x669c053fe14f2493990c0c90d8d2870cd45e2630b34b8a2b4f02869301987713',
  splitV3: '0xb6a6b8b17a43b07b9359dd12d304e42077eede9e672f8646144842c8604582a4',
  mergeV3: '0xf233f7be4ce81130a78e8eb2fa626497586c56094d27bfec2e196471e9c60301',
  redeemV3: '0x4fd474b703f46b453536518b4cbc159dfbea6fd663233763d321a9bc8ccdf97f',
  horizontalSplit: '0x9dbee20759d31417e9b0d739e07904f87139522ce89cf2f6ad78e299067674ce',
  horizontalMerge: '0xbfdd473162148936b92fc229a1d66bcded27968d61ec543cbd86b433fd2d7b4b',
  positionConverted: '0x975e919c2cacb75b8a9fc78ddf455a5211812df2f388c877c8d3adfe156e2779',
  redemption: '0xeebddeddf4ae1ee54a48517af27958e7666d69c7ba2e3e7c2b0ff87ef5f4491e',
  binaryRedemption: '0xb434294b5904213c83a167af0068ab82637c6fd4fac945e2abc74ed8d3f4d52a',
  negRiskRedemption: '0x74a51ebefec30281ec6849b727ec7916f9b1a3e5e148d6771d98315215b38b96',
  feeRefunded: '0xb608d2bf25d8b4b744ba23ce2ea9802ea955e216c064a62f42152fbf98958d24',
  legacyRefund: '0x18fe0464eb77016dc4e227eb0d690e4002756d82b442143bbfb874548952b5f2',
  transfer: '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  single: '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62',
  batch: '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb',
  orderV1: '0xd0a08e8c493f9c94f29311604c9de1b4e8c8d4c06bd0c789af57f2d65bfec0f6',
  orderV2: '0xd543adfd945773f1a62f74f0ee55a5e3b9b1a28262980ba90b1a89f2ea84d8ee',
  resolution: '0xb44d84d3289691f71497564b85d4233648d9dbae8cbdbb4329f301c3a0185894',
  split: '0x2e6bb91f8cbcda0c93623c54d0403a43514fabc40084ec96b6d5379a74786298',
  merge: '0x6f13ca62553fcc2bcd2372180a43949c1e4cebba603901ede2f4e14f36b282ca',
  redeem: '0x2682012a4a4f1973119f1c9b90745d1bd91fa2bab387344f044cb3586864d18d',
  converted: '0xb03d19dddbc72a87e735ff0ea3b57bef133ebe44e1894284916a84044deb367e',
  negSplit: '0xbbed930dbfb7907ae2d60ddf78345610214f26419a0128df39b6cc3d9e5df9b0',
  negMerge: '0xba33ac50d8894676597e6e35dc09cff59854708b642cd069d21eb9c7ca072a04',
  negRedeem: '0x9140a6a270ef945260c03894b3c6b3b2695e9d5101feef0ff24fec960cfd3224',
  feeCharged: '0x55bb3cade9d43b798a4fe5ffdd05024b2d7870df53920673bfc7e68047cd0ab1',
  matchedV1: '0x63bf4d16b7fa898ef4c4b2b6d90fd201e9c56313b65638af6088d149d2ce956c',
  matchedV2: '0x174b3811690657c217184f89418266767c87e4805d09680c39fc9c031c0cab7c',
  approval: '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925',
  approvalForAll: '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31',
} as const
export type Log = {
  blockHash: string
  transactionHash: string
  blockNumber: string
  transactionIndex: string
  logIndex: string
  address: string
  topics: string[]
  data: string
  removed?: boolean
}
export type EventFields = Pick<Log, 'address' | 'logIndex' | 'topics' | 'data'>
export type RpcReceipt = Omit<Log, 'logIndex' | 'topics' | 'address' | 'data' | 'removed'> & {
  logs: Log[]
  status: string
}
export type Contract = {
  address: string
  kind: keyof typeof candidates
  start: number
  through: number
  decimals: number
  evidence: string
}
export function hexInt(hex: string) {
  requireFact(typeof hex === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,13})$/i.test(hex), 'INVALID_HEX')
  return integer(Number(hex))
}
export const word = (n: bigint) => atoms(String(n), false).toString(16).padStart(64, '0')
const indexed = (topic: string) => {
  requireFact(/^0x0{24}/.test(hash(topic)), 'ABI_ADDRESS')
  return address('0x' + topic.slice(26))
}
function words(data: string) {
  requireFact(
    typeof data === 'string' &&
      data.length <= 1_048_578 &&
      /^0x[0-9a-f]*$/i.test(data) &&
      data.length % 64 === 2,
    'ABI_WORDS',
  )
  const result: bigint[] = []
  for (let i = 2; i < data.length; i += 64) result.push(BigInt('0x' + data.slice(i, i + 64)))
  return result
}
export function payoutVector(log: EventFields) {
  const w = words(log.data)
  requireFact(
    log.topics[0] === topics.resolution &&
      log.topics.length === 4 &&
      w.length >= 5 &&
      w[0] >= 2n &&
      w[0] <= 256n &&
      w[1] === 64n &&
      w[2] === w[0] &&
      BigInt(w.length) === 3n + w[2],
    'RESOLUTION_ABI',
  )
  const numerators = w.slice(3)
  const denominator = numerators.reduce((a, b) => a + b, 0n)
  requireFact(denominator > 0n, 'INVALID_PAYOUT')
  return {
    condition: hash(log.topics[1]),
    oracle: indexed(log.topics[2]),
    question: hash(log.topics[3]),
    numerators,
    denominator,
  }
}

// V2 structural IDs are bytes31 / bytes29 left aligned and right-padded
// in ABI topics. These masks are *not* valid for legacy CTF token IDs.
export function positionParts(token: string) {
  requireFact(isToken(token), 'POSITION_ID')
  const id = BigInt(token)
  return {
    module: Number(id >> 248n),
    condition: '0x' + word(id & ~255n),
    event: '0x' + word(id & ~0xffffffn),
    arity: Number((id >> 104n) & 65535n),
    conditionIndex: Number((id >> 8n) & 65535n),
    outcome: Number(id & 255n),
  }
}
export function managerPayout(data: string) {
  const w = words(data)
  requireFact(
    w[0] === 32n &&
      ((w[1] === 0n && w.length === 2) || (w[1] === 2n && w.length === 4 && w[2] + w[3] === 1_000_000n)),
    'MODULE_PAYOUT',
  )
  return w.slice(2)
}

function parseOrder(log: EventFields, logIndex: number, v2: boolean): Order {
  const w = words(log.data)
  requireFact(log.topics.length === 4 && w.length === (v2 ? 7 : 5), 'ORDER_ABI')
  const [left, right, made, taken, fee] = w
  requireFact(v2 ? left <= 1n : (left === 0n) !== (right === 0n), 'ORDER_SIDE')
  const buy = left === 0n
  const token = String(v2 || buy ? right : left)
  requireFact(isToken(token) && made > 0n && taken > 0n, 'ORDER_VALUES')
  return {
    orderHash: hash(log.topics[1]),
    maker: indexed(log.topics[2]),
    taker: indexed(log.topics[3]),
    side: buy ? 'BUY' : 'SELL',
    token,
    quantity: String(buy ? taken : made),
    gross: String(buy ? made : taken),
    fee: String(fee),
    feeAsset: v2 ? 'pUSD' : buy ? token : 'USDC.e',
    contract: log.address,
    logIndex,
    fillIndex: 0,
  }
}

function action(event: string, t: string[], w: bigint[]) {
  // These logs constrain the economic classification. They are never
  // additional quantity changes on top of the Transfer logs.
  if (event === 'matchedV1' || event === 'matchedV2') {
    requireFact(t.length === 3 && w.length === 4, 'MATCHED_ABI')
    return { order: hash(t[1]), maker: indexed(t[2]), fields: w.map(String) }
  }
  if (event === 'approval' || event === 'approvalForAll') {
    requireFact(t.length === 3 && w.length === 1, 'APPROVAL_ABI')
    return { owner: indexed(t[1]), operator: indexed(t[2]) }
  }
  if (event === 'feeCharged') {
    requireFact(t.length === 2 && w.length === 1, 'FEE_ABI')
    return { receiver: indexed(t[1]), amount: String(w[0]) }
  }
  if (event === 'registered' || event === 'migrationResolved') {
    requireFact(
      t.length === 3 &&
        t[1].endsWith('00') &&
        (event === 'registered'
          ? w.length === 0
          : w.length === 4 && w[0] + w[1] > 0n && w[2] + w[3] === 1_000_000n),
      'MIGRATION_ABI',
    )
    return { condition: t[1], legacy: t[2], payouts: w.map(String) }
  }
  if (event === 'eventPrepared') {
    requireFact(t.length === 2 && t[1].endsWith('000000') && w.length === 2, 'EVENT_ABI')
    return { market: t[1], count: String(w[0]), legacy: '0x' + word(w[1]) }
  }
  if (event === 'resolvedV3' || event === 'reportedV3') {
    const condition = t.at(-1)!
    requireFact(
      t.length === (event === 'resolvedV3' ? 2 : 3) &&
        condition.endsWith('00') &&
        w.length === 4 &&
        w[0] === 32n &&
        w[1] === 2n &&
        w[2] + w[3] === 1_000_000n,
      'RESULT_ABI',
    )
    return {
      condition,
      payouts: w.slice(2).map(String),
      ...(event === 'reportedV3' && { resolver: indexed(t[1]) }),
    }
  }
  if (event === 'feeRefunded') {
    requireFact(t.length === 4 && w.length === 2 && w[1] <= BigInt(t[3]), 'REFUND_ABI')
    return {
      order: t[1],
      recipient: indexed(t[2]),
      id: String(w[0]),
      amount: String(w[1]),
      charged: String(BigInt(t[3])),
    }
  }
  if (event === 'legacyRefund') {
    requireFact(t.length === 1 && w.length === 4, 'REFUND_ABI')
    return {
      currency: indexed('0x' + word(w[0])),
      recipient: indexed('0x' + word(w[1])),
      id: String(w[2]),
      amount: String(w[3]),
    }
  }
  const holder = indexed(t[1])
  if (event === 'redemption' || event === 'binaryRedemption' || event === 'negRiskRedemption') {
    requireFact(t.length === 3 && w.length === 1, 'AUTO_REDEEM_ABI')
    return {
      holder,
      ...(event === 'redemption' ? { position: String(BigInt(t[2])) } : { condition: t[2] }),
      payout: String(w[0]),
    }
  }
  if (event === 'migrated') {
    requireFact(
      t.length === 4 &&
        w.length === 2 &&
        w[0] <= 1n &&
        t[2].endsWith('00') &&
        BigInt(t[3]) === BigInt(t[2]) + w[0],
      'MIGRATION_ABI',
    )
    return {
      holder,
      condition: t[2],
      position: String(BigInt(t[3])),
      outcome: Number(w[0]),
      amount: String(w[1]),
    }
  }
  if (event === 'splitV3' || event === 'mergeV3') {
    requireFact(
      t.length === 4 && t[2].endsWith('00') && w.length === (event === 'splitV3' ? 2 : 1),
      'MODULE_ABI',
    )
    return {
      holder,
      condition: t[2],
      recipient: indexed(t[3]),
      amount: String(w.at(-1)),
      ...(event === 'splitV3' && { recipient1: indexed('0x' + word(w[0])) }),
    }
  }
  if (event === 'horizontalSplit' || event === 'horizontalMerge' || event === 'positionConverted') {
    requireFact(
      t.length === 4 && t[2].endsWith('000000') && w.length === (event === 'positionConverted' ? 2 : 1),
      'MODULE_ABI',
    )
    return {
      holder,
      market: t[2],
      recipient: indexed(t[3]),
      amount: String(w.at(-1)),
      ...(event === 'positionConverted' && { conditionIndex: String(w[0]) }),
    }
  }
  if (event === 'redeemV3') {
    requireFact(t.length === 4 && w.length === 2 && w[1] <= w[0], 'MODULE_ABI')
    return {
      holder,
      position: String(BigInt(t[2])),
      recipient: indexed(t[3]),
      amount: String(w[0]),
      payout: String(w[1]),
    }
  }
  if (event === 'converted') {
    requireFact(t.length === 4 && w.length === 1, 'CONVERSION_ABI')
    return { holder, market: t[2], indexSet: String(BigInt(t[3])), amount: String(w[0]) }
  }
  if (event === 'negSplit' || event === 'negMerge') {
    requireFact(t.length === 3 && w.length === 1, 'NEG_RISK_ABI')
    return { holder, condition: t[2], amount: String(w[0]) }
  }
  if (event === 'negRedeem') {
    requireFact(
      t.length === 3 && w.length >= 4 && w[0] === 64n && w[2] === BigInt(w.length - 3),
      'NEG_REDEMPTION_ABI',
    )
    return { holder, condition: t[2], payout: String(w[1]), amounts: w.slice(3).map(String) }
  }
  requireFact(
    t.length === 4 && w.length >= 5 && w[1] === 96n && w[3] === BigInt(w.length - 4),
    'CTF_ACTION_ABI',
  )
  const partition = w.slice(4).map(String)
  if (event === 'redeem')
    return {
      holder,
      collateral: indexed(t[2]),
      parent: t[3],
      condition: '0x' + word(w[0]),
      payout: String(w[2]),
      partition,
    }
  return {
    holder,
    collateral: indexed('0x' + word(w[0])),
    parent: t[2],
    condition: t[3],
    amount: String(w[2]),
    partition,
  }
}
export function decodeReceipt(
  raw: RpcReceipt,
  block: Block,
  registry: Contract[],
  evidence: string,
  entries: Entry[] = [],
) {
  const tx = hash(raw.transactionHash)
  const transactionIndex = hexInt(raw.transactionIndex)
  requireFact(
    hexInt(raw.status) === 1 &&
      hexInt(raw.blockNumber) === block.number &&
      hash(raw.blockHash) === block.hash,
    'RECEIPT_ANCHOR',
  )
  for (const log of raw.logs)
    requireFact(
      !log.removed &&
        log.blockHash === block.hash &&
        log.transactionHash === tx &&
        hexInt(log.blockNumber) === block.number &&
        hexInt(log.transactionIndex) === transactionIndex,
      'REORG_OR_LOG_ID',
    )
  const active = registry.filter(
    (c) => c.start <= block.number && c.through >= block.number && c.evidence && c.decimals === 6,
  )
  const { transfers, orders, ...context } = decodeEvents(raw.logs, active)
  const receipt: Receipt = { tx, block, transactionIndex, evidence, transfers, orders, entries }
  return { receipt, ...context }
}

// Pure ABI interpretation of selected log fields. No implicit block hash,
// transaction identity or completeness. Only decodeReceipt may bind a receipt.
export function decodeEvents(logs: EventFields[], registry: Pick<Contract, 'kind' | 'address'>[]) {
  const transfers: RawMovement[] = [],
    orders: Order[] = []
  const seen = new Set<number>()
  const unsupported: number[] = []
  const actions: {
    index: number
    event: string
    contract: string
    details: ReturnType<typeof action>
  }[] = []
  const resolutions = []
  for (const log of logs) {
    const logIndex = hexInt(log.logIndex)
    requireFact(!seen.has(logIndex), 'REORG_OR_LOG_ID')
    seen.add(logIndex)
    const contract = address(log.address.toLowerCase())
    const found = registry.filter((c) => c.address === contract)
    requireFact(found.length <= 1, 'OVERLAPPING_DEPLOYMENTS')
    const record = found[0]
    const t = log.topics.map((x) => hash(x.toLowerCase()))
    const topic = t[0]
    if (!record) {
      unsupported.push(logIndex)
      continue
    }
    const kind = record.kind
    const w = words(log.data)
    const move = (asset: string, quantity: bigint, from: string, to: string, subIndex = 0) => {
      requireFact(isCash(asset) || isToken(asset), 'UNSUPPORTED_ASSET')
      transfers.push({ contract, asset, quantity: String(quantity), from, to, logIndex, subIndex })
    }
    if (isCash(kind) && topic === topics.transfer) {
      requireFact(w.length === 1 && t.length === 3, 'TRANSFER_ABI')
      move(kind, w[0], indexed(t[1]), indexed(t[2]))
    } else if (
      (kind === 'ctf' || kind === 'manager') &&
      (topic === topics.single || topic === topics.batch)
    ) {
      requireFact(t.length === 4, 'ERC1155_TOPICS')
      indexed(t[1])
      const from = indexed(t[2]),
        to = indexed(t[3])
      if (topic === topics.single) {
        requireFact(w.length === 2, 'SINGLE_ABI')
        move(String(w[0]), w[1], from, to)
      } else {
        requireFact(w.length >= 4 && w[0] === 64n && w[2] > 0n && w[2] <= 8190n, 'BATCH_ABI')
        const n = Number(w[2])
        requireFact(
          w[1] === BigInt((n + 3) * 32) && w[3 + n] === w[2] && w.length === 4 + 2 * n,
          'BATCH_LENGTH',
        )
        for (let i = 0; i < n; i++) move(String(w[3 + i]), w[4 + n + i], from, to, i)
      }
    } else if (
      (topic === topics.orderV1 && (kind === 'v1' || kind === 'negV1')) ||
      (topic === topics.orderV2 && (kind === 'v2' || kind === 'negV2' || kind === 'v3'))
    ) {
      orders.push(
        parseOrder({ ...log, address: contract, topics: t }, logIndex, topic === topics.orderV2),
      )
    } else if (kind === 'ctf' && topic === topics.resolution)
      resolutions.push(payoutVector({ ...log, topics: t }))
    else {
      const event = Object.entries(topics).find(([, v]) => v === topic)?.[0]
      const allowed =
        kind === 'ctf'
          ? ['split', 'merge', 'redeem', 'approvalForAll']
          : kind === 'manager'
            ? ['approvalForAll']
            : kind === 'binaryModule' || kind === 'negRiskModule'
              ? [
                  'registered',
                  'migrated',
                  'migrationResolved',
                  'resolvedV3',
                  'reportedV3',
                  'splitV3',
                  'mergeV3',
                  'redeemV3',
                  ...(kind === 'negRiskModule'
                    ? ['eventPrepared', 'horizontalSplit', 'horizontalMerge', 'positionConverted']
                    : []),
                ]
              : kind === 'feeModule' || kind === 'negFeeModule' || kind === 'legacyNegFeeModule'
                ? ['feeRefunded', 'legacyRefund']
                : kind === 'autoRedeemer'
                  ? ['redemption', 'binaryRedemption', 'negRiskRedemption']
                  : kind === 'adapter'
                    ? ['converted', 'negSplit', 'negMerge', 'negRedeem']
                    : kind === 'v2' || kind === 'negV2' || kind === 'v3'
                      ? ['feeCharged', 'matchedV2']
                      : kind === 'v1' || kind === 'negV1'
                        ? ['matchedV1']
                        : isCash(kind)
                          ? ['approval']
                          : []
      if (event && allowed.includes(event))
        actions.push({ index: logIndex, event, contract, details: action(event, t, w) })
      else unsupported.push(logIndex)
    }
  }
  // A number is never a complete ERC-1155 identity on its own. This ledger
  // projects down to numeric API IDs only after rejecting collisions.
  const ledgers = new Map<string, string>()
  for (const m of transfers)
    if (isToken(m.asset)) {
      const current = ledgers.get(m.asset)
      requireFact(!current || current === m.contract, 'AMBIGUOUS_POSITION_CONTRACT')
      ledgers.set(m.asset, m.contract)
    }
  for (const order of orders) {
    const issuer = ledgers.get(order.token)
    if (!issuer) continue
    const found = registry.find((c) => c.address === order.contract)
    const expected = found?.kind === 'v3' ? 'manager' : 'ctf'
    requireFact(
      registry.some((c) => c.address === issuer && c.kind === expected),
      'WRONG_POSITION_CONTRACT',
    )
  }
  return { transfers, orders, actions, resolutions, unsupported }
}

// Only straightforward, wallet-owned, cash-fee executions can be proposed
// automatically. The caller must still reconcile the actual raw transfers.
export function proposeTrades(r: Pick<Receipt, 'orders' | 'evidence'>, wallet: string) {
  address(wallet)
  return r.orders
    .filter((o) => o.maker === wallet)
    .map((o): Entry => {
      const q = atoms(o.quantity, false),
        gross = atoms(o.gross, false),
        fee = atoms(o.fee, false)
      const buy = o.side === 'BUY'
      requireFact(!fee || isCash(o.feeAsset), 'TOKEN_FEE_REQUIRES_ATTRIBUTION')
      const currency = isCash(o.feeAsset) ? o.feeAsset : 'USDC.e'
      return {
        index: o.logIndex,
        type: o.side,
        fee: o.fee,
        orderLog: o.logIndex,
        evidence: r.evidence,
        legs: [
          { asset: currency, delta: String((buy ? -gross : gross) - fee) },
          { asset: o.token, delta: String(buy ? q : -q) },
        ],
      }
    })
}
