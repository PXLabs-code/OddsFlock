import { account, addr, begin as initial, id, micro, str } from './reconciliation-fixture'
import { Archive } from '../../scripts/reconciliation/archive'
import { activityParams } from '../../scripts/reconciliation/markets'
import { type Bundle } from '../../scripts/reconciliation/review'
import { balances, walletFilters, matchesFilter } from '../../scripts/reconciliation/chain'
import { bookQuote } from '../../scripts/reconciliation/quotes'
import { canonical } from '@/features/reconciliation/amount'
import {
  candidates,
  decodeReceipt,
  proposeTrades,
  topics,
  word,
  type Contract,
} from '@/features/reconciliation/polygon'

// Synthetic receipts and balances generated entirely in process for an
// isolated archive. The CLI test supplies a past window with real clock checks.
export function fixture(db: Archive, begin = initial, serial = 1) {
  const end = begin + 86400
  const { a, mark } = account({ pUSD: 500 }, {}, addr(serial))
  const position = serial - 1
  const hex = (num: number) => '0x' + num.toString(16)
  a.start = begin
  a.end = end
  let captured = end + 2
  const findings: { proof: string; purpose: string }[] = []
  function ingest(source: 'A' | 'B' | 'C' | 'D', request: string, body: unknown, ...roles: string[]) {
    const upstream =
      source === 'A'
        ? 'data-api.polymarket.com'
        : source === 'D'
          ? 'polygon.blockscout.com'
          : 'polygon.drpc.org'
    const proof = db.put({
      source,
      upstream,
      request,
      captured,
      status: 200,
      bytes: Buffer.from(canonical(body)),
    })
    for (const purpose of roles) findings.push({ proof, purpose })
    return proof
  }
  function rpc(method: string, params: unknown[], result: unknown, ...roles: string[]) {
    return ingest(
      method === 'eth_call' ? 'C' : 'B',
      canonical({ jsonrpc: '2.0', id: 1, method, params }),
      { jsonrpc: '2.0', id: 1, result },
      ...roles,
    )
  }
  function block(n: number, final = false) {
    const at = begin + n - 1
    captured = Math.max(at, captured)
    const number = '0x' + n.toString(16),
      hash = id(n),
      parentHash = id(n - 1)
    const evidence = rpc(
      'eth_getBlockByNumber',
      [final ? 'finalized' : number, false],
      { hash, number, parentHash, timestamp: '0x' + at.toString(16) },
      final ? 'finality' : 'snapshot',
      'inventory',
      'history',
    )
    const b = { number: n, hash, at, evidence, nextAt: at + 1 }
    db.recordBlock(b, parentHash, evidence)
    return b
  }
  a.opening.block = block(1)
  a.closing.block = block(86401)
  const opening = block(2),
    closing = block(86402),
    finality = block(86403, true)
  a.opening.inventoryEvidence = a.opening.block.evidence
  a.closing.inventoryEvidence = a.closing.block.evidence
  a.evidence.finality = finality.evidence
  a.evidence.history = a.opening.block.evidence
  const registry = (['pUSD', 'ctf', 'v2'] as const).map((kind): Contract => {
    const evidence = rpc(
      'eth_getCode',
      [candidates[kind], '0x1'],
      '0x0102',
      'deployment',
      'contracts',
      'cashParity',
    )
    return { kind, address: candidates[kind], decimals: 6, start: 1, through: 86403, evidence }
  })
  a.evidence.contracts = a.evidence.cashParity = registry[0].evidence
  const tx = id(100001 + position)
  const meta = {
    transactionHash: tx,
    transactionIndex: hex(position),
    blockHash: opening.hash,
    blockNumber: '0x2',
  }
  const raw = {
    ...meta,
    status: '0x1',
    logs: [
      {
        ...meta,
        address: candidates.pUSD,
        topics: [topics.transfer, id(serial), id(2)],
        logIndex: hex(position * 3),
        data: '0x' + word(micro(100)),
      },
      {
        ...meta,
        address: candidates.ctf,
        topics: [topics.single, id(2), id(2), id(serial)],
        logIndex: hex(position * 3 + 1),
        data: '0x' + word(9n) + word(micro(200)),
      },
      {
        ...meta,
        address: candidates.v2,
        topics: [topics.orderV2, id(47 + position), id(serial), id(2)],
        logIndex: hex(position * 3 + 2),
        data: '0x' + [0n, 9n, micro(100), micro(200), 0n, 0n, 0n].map(word).join(''),
      },
    ],
  }
  const proof = rpc('eth_getTransactionReceipt', [tx], raw, 'receipt', 'entry', 'transfers', 'fees')
  const { receipt } = decodeReceipt(raw, opening, registry, proof)
  receipt.entries = proposeTrades(receipt, a.wallet)
  receipt.entries[0].price = '500000'
  receipt.entries[0].condition = id(49)
  a.receipts = [receipt]
  a.evidence.transfers = a.evidence.fees = proof
  const items = receipt.transfers.map((m) => ({
    transaction_hash: tx,
    token: { type: m.asset === 'pUSD' ? 'ERC-20' : 'ERC-1155', address_hash: m.contract },
    from: { hash: m.from },
    to: { hash: m.to },
    total: { token_id: m.asset, value: m.quantity },
  }))
  const index = ingest(
    'D',
    '/api/v2/transactions/' + tx + '/token-transfers',
    { items, next_page_params: null },
    'independent',
  )
  a.evidence.independent = index
  const page = (direction: 'ASC' | 'DESC') =>
    ingest(
      'A',
      '/v2/activity?' + new URLSearchParams(activityParams(a, direction, 500)),
      {
        data: [
          {
            proxy_wallet: addr(serial),
            transaction_hash: tx,
            condition_id: id(49),
            side: 'BUY',
            type: 'TRADE',
            token_id: '9',
            price: 0.5,
            size: 200,
            usdc_size: 100,
            timestamp: begin + 1,
          },
        ],
        pagination: { has_more: false, next_cursor: null },
      },
      'pagination',
      'activity',
    )
  const pages = { limit: 500, ASC: [page('ASC')], DESC: [page('DESC')] }
  a.evidence.pagination = pages.ASC[0]
  a.evidence.activity = pages.DESC[0]
  a.activity = [
    {
      tx,
      condition: id(49),
      side: 'BUY',
      token: '9',
      price: '500000',
      quantity: str(200),
      amount: str(100),
      at: begin + 1,
    },
  ]
  a.closing.balances = [
    { asset: 'pUSD', quantity: str(400) },
    { asset: '9', quantity: str(200) },
  ]
  const boundary = (side: 'opening' | 'closing', next: string) => {
    const snapshot = a[side],
      n = snapshot.block.number
    return {
      next,
      finality: finality.evidence,
      balances: Object.fromEntries(
        balances(a.wallet, registry, n, ['9']).map(({ asset, to, data }) => {
          const value = snapshot.balances.find((b) => b.asset === asset)?.quantity ?? '0'
          return [
            asset,
            rpc('eth_call', [{ to, data }, '0x' + n.toString(16)], '0x' + word(BigInt(value))),
          ]
        }),
      ),
    }
  }
  mark('9', '0.75')
  const quote = db.put({
    source: 'A',
    request: '/book?token_id=9',
    upstream: 'clob.polymarket.com',
    status: 200,
    captured: end + 2,
    bytes: Buffer.from(
      canonical({
        asset_id: '9',
        timestamp: String(end * 1000),
        last_trade_price: '0.75',
        bids: [{ price: '0.74', size: '220' }],
        asks: [{ price: '0.76', size: '200' }],
      }),
    ),
  })
  findings.push({ proof: quote, purpose: 'valuation' })
  a.marks[0].quotes = [bookQuote(db, quote, '9')]
  const logPages = walletFilters(a.wallet).map((topics) =>
    rpc(
      'eth_getLogs',
      [{ fromBlock: '0x2', toBlock: '0x15181', topics }],
      raw.logs.filter((l) => matchesFilter(l, topics)),
    ),
  )
  const networks = { 'polygon.drpc.org': rpc('eth_chainId', [], '0x89') }
  const decimals = {
    [registry[0].evidence]: rpc(
      'eth_call',
      [{ to: candidates.pUSD, data: '0x313ce567' }, '0x1'],
      '0x' + word(6n),
    ),
  }
  const funding = {
    transactionHash: id(90000 + position),
    blockNumber: '0x1',
    blockHash: a.opening.block.hash,
    transactionIndex: hex(position),
    logIndex: hex(position),
    address: candidates.pUSD,
    topics: [topics.transfer, id(2), id(serial)],
    data: '0x' + word(micro(500)),
  }
  const prehistory = {
    logPages: walletFilters(a.wallet).map((topics) =>
      rpc(
        'eth_getLogs',
        [{ fromBlock: '0x0', toBlock: '0x1', topics }],
        matchesFilter(funding, topics) ? [funding] : [],
      ),
    ),
  }
  const bundle: Bundle = {
    audit: a,
    registry,
    pages,
    networks,
    decimals,
    logPages,
    prehistory,
    independent: { [tx]: index },
    anchors: {
      opening: boundary('opening', opening.evidence),
      closing: boundary('closing', closing.evidence),
    },
  }
  return { bundle, findings, block, rpc, ingest }
}
