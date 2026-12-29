import {
  add,
  address,
  atoms,
  canonical,
  differences,
  hash,
  integer,
  requireFact,
} from '@/features/reconciliation/amount'
import {
  isCash,
  isToken,
  movementKey,
  type Anchor,
  type Balance,
  type Block,
  type Receipt,
} from '@/features/reconciliation/model'
import {
  candidates,
  decodeReceipt,
  hexInt,
  managerPayout,
  positionParts,
  topics,
  word,
  type Contract,
  type Log,
  type RpcReceipt,
} from '@/features/reconciliation/polygon'
import { digest, field, lossless, object } from './pages'
import { Reader, SourceFailure, type RpcHost } from './public-read'

const hex = (n: number) => '0x' + integer(n).toString(16)
const topicAddress = (wallet: string) => '0x' + address(wallet).slice(2).padStart(64, '0')
export function walletFilters(wallet: string): (string | string[] | null)[][] {
  const who = topicAddress(wallet),
    multi = [topics.single, topics.batch],
    order = [topics.orderV1, topics.orderV2]
  return [
    [topics.transfer, who],
    [topics.transfer, null, who],
    [multi, null, who],
    [multi, null, null, who],
    [order, null, who],
    [order, null, null, who],
  ]
}
export const matchesFilter = (log: Log, filter: (string | string[] | null)[]) =>
  filter.every(
    (f, i) => f === null || (typeof f === 'string' ? f === log.topics[i] : f.includes(log.topics[i])),
  )
export function header(value: unknown) {
  const b = object(value)
  return {
    number: hexInt(field(b.number)),
    at: hexInt(field(b.timestamp)),
    hash: hash(field(b.hash)),
    parent: hash(field(b.parentHash)),
  }
}
export function parseUint(value: unknown) {
  const raw = field(value)
  requireFact(/^0x[a-f0-9]{64}$/.test(raw), 'STATE_UNAVAILABLE')
  return BigInt(raw).toString()
}
export function balances(wallet: string, registry: Contract[], height: number, tokens: string[]) {
  address(wallet)
  const active = registry.filter((c) => c.start <= height && height <= c.through)
  const who = topicAddress(wallet).slice(2)
  requireFact(new Set(tokens).size === tokens.length && tokens.every(isToken), 'POSITION_SET')
  if (height === 0 && registry.length && registry.every((c) => c.start > 0)) return []
  const issuers = active.filter((c) => c.kind === 'ctf' || c.kind === 'manager')
  const calls: { asset: string; to: string; data: string; key: string }[] = []
  for (const c of active) {
    requireFact(c.evidence && c.decimals === 6, 'UNCONFIRMED_REGISTRY')
    if (isCash(c.kind))
      calls.push({ asset: c.kind, key: c.kind, to: address(c.address), data: '0x70a08231' + who })
    if (c.kind === 'ctf' || c.kind === 'manager')
      for (const token of tokens)
        calls.push({
          asset: token,
          key: issuers.length > 1 ? c.address + '/' + token : token,
          to: address(c.address),
          data: '0x00fdd58e' + who + word(atoms(token, false)),
        })
  }
  requireFact(
    active.some((c) => isCash(c.kind)) &&
      (!tokens.length || issuers.length > 0) &&
      new Set(calls.map((c) => c.key)).size === calls.length,
    'MISSING_OR_AMBIGUOUS_CONTRACT',
  )
  return calls
}
export function bindIssuer(issuers: Map<string, string>, asset: string, issuer: string) {
  if (!isToken(asset)) return
  const old = issuers.get(asset)
  requireFact(old === undefined || old === address(issuer), 'AMBIGUOUS_POSITION_CONTRACT')
  issuers.set(asset, address(issuer))
}
type BlockRef = ReturnType<typeof header> & { ref: string }
export class PolygonReader {
  private ready = false
  private blocks = new Map<number, BlockRef>()
  constructor(
    readonly source: Reader,
    readonly host: RpcHost = 'polygon-bor-rpc.publicnode.com',
  ) {}
  async network() {
    const r = await this.source.rpc(this.host, ['eth_chainId', []])
    requireFact(hexInt(field(r.value)) === 137, 'CHAIN_ID')
    this.ready = true
    return r.ref
  }
  async block(height: number | 'finalized', fresh = false): Promise<BlockRef> {
    if (!this.ready) await this.network()
    if (height !== 'finalized' && !fresh) {
      const hit = this.blocks.get(height)
      if (hit) return hit
    }
    const r = await this.source.rpc(this.host, [
      'eth_getBlockByNumber',
      [height === 'finalized' ? height : hex(height), false],
    ])
    const b = { ...header(r.value), ref: r.ref }
    requireFact(height === 'finalized' || height === b.number, 'WRONG_BLOCK')
    if (this.source.archive.recordBlock(b, b.parent, b.ref)) {
      this.blocks.clear()
      throw Error('REORG')
    }
    this.blocks.set(b.number, b)
    return b
  }
  async anchor(at: number, height?: number) {
    integer(at)
    const settled = await this.block('finalized', true)
    requireFact(settled.at > at, 'UNFINALIZED_CUTOFF')
    let low = 0,
      high = settled.number
    if (height === undefined && at > 0) {
      while (low + 1 < high) {
        const mid = Math.floor((low + high) / 2)
        if ((await this.block(mid)).at <= at) low = mid
        else high = mid
      }
    }
    const b = await this.block(height ?? low, true)
    const next = await this.block(b.number + 1, true)
    requireFact(
      b.number < settled.number &&
        next.parent === b.hash &&
        (b.at <= at || (at === 0 && b.number === 0)) &&
        next.at > at,
      'BOUNDARY_NOT_PROVEN',
    )
    const anchor: Anchor = { number: b.number, at: b.at, hash: b.hash, nextAt: next.at, evidence: b.ref }
    return { anchor, next: next.ref, finality: settled.ref }
  }
  private async call(to: string, data: string, height: number, resume?: string) {
    if (!this.ready) await this.network()
    const r = await this.source.rpc(
      this.host,
      ['eth_call', [{ to: address(to), data }, hex(height)]],
      'C',
      resume,
    )
    return { value: parseUint(r.value), ref: r.ref }
  }
  async state(wallet: string, anchor: Anchor, contracts: Contract[], tokens: string[], run?: string) {
    const first = await this.block(anchor.number, true)
    requireFact(first.hash === anchor.hash && first.at === anchor.at, 'REORG')
    const assets = balances(wallet, contracts, anchor.number, tokens)
    const archive = this.source.archive
    const fork = archive.forkVersion(anchor.number)
    const stream = run
      ? digest(canonical(['state', run, this.host, wallet, anchor.number, anchor.hash, fork]))
      : undefined
    const values = new Map<string, string>(),
      proofs: Record<string, string> = {}
    const issuers = new Map<string, string>()
    for (const { asset, to, data, key } of assets) {
      const step = to + '/' + data
      const prior = stream ? archive.savedPage(stream, step) : undefined
      const { value, ref } = await this.call(to, data, anchor.number, prior?.artifact)
      if (stream && !prior) archive.savePage(stream, step, null, ref)
      proofs[key] = ref
      if (value !== '0') bindIssuer(issuers, asset, to)
      if (value !== '0' || !values.has(asset)) values.set(asset, value)
    }
    requireFact(
      (await this.block(anchor.number, true)).hash === anchor.hash &&
        archive.forkVersion(anchor.number) === fork,
      'REORG',
    )
    return {
      block: anchor,
      balances: [...values].map(([asset, quantity]) => ({ asset, quantity })),
      proofs,
      issuers: Object.fromEntries(issuers),
    }
  }
  async payout(ctf: string, condition: string, index: number, b: Block) {
    const key = hash(condition).slice(2)
    requireFact((await this.block(b.number, true)).hash === b.hash, 'REORG')
    const d = await this.call(ctf, '0xdd34de67' + key, b.number)
    if (!atoms(d.value)) {
      requireFact((await this.block(b.number, true)).hash === b.hash, 'REORG')
      return { resolved: false, proofs: [d.ref] }
    }
    const n = await this.call(ctf, '0x0504c814' + key + word(BigInt(integer(index))), b.number)
    requireFact(atoms(n.value) <= atoms(d.value), 'PAYOUT_RATIO')
    requireFact((await this.block(b.number, true)).hash === b.hash, 'REORG')
    return { resolved: true, numerator: n.value, denominator: d.value, proofs: [d.ref, n.ref] }
  }
  async moduleResult(module: string, token: string, b: Block) {
    if (!this.ready) await this.network()
    const parts = positionParts(token)
    requireFact([1, 2].includes(parts.module) && parts.outcome <= 1, 'UNSUPPORTED_MODULE')
    requireFact((await this.block(b.number, true)).hash === b.hash, 'REORG')
    const result = await this.source.rpc(
      this.host,
      [
        'eth_call',
        [{ to: address(module), data: '0xe4939c77' + parts.condition.slice(2) }, hex(b.number)],
      ],
      'C',
    )
    const vector = managerPayout(field(result.value))
    requireFact((await this.block(b.number, true)).hash === b.hash, 'REORG')
    return {
      parts,
      evidence: result.ref,
      resolved: !!vector.length,
      ...(vector.length && { numerator: String(vector[parts.outcome]), denominator: '1000000' }),
    }
  }
  async code(kind: keyof typeof candidates, height: number) {
    if (!this.ready) await this.network()
    const account = address(candidates[kind])
    const r = await this.source.rpc(this.host, ['eth_getCode', [account, hex(height)]])
    requireFact(typeof r.value === 'string' && /^0x([0-9a-f]{2})+$/.test(r.value), 'NO_CODE')
    const decimals = isCash(kind) ? await this.call(account, '0x313ce567', height) : null
    return {
      ref: r.ref,
      account,
      height,
      kind,
      bytecodeSha256: digest(Buffer.from(r.value.slice(2), 'hex')),
      decimals,
    }
  }
  async receipt(tx: string, registry: Contract[]) {
    if (!this.ready) await this.network()
    const result = await this.source.rpc(this.host, ['eth_getTransactionReceipt', [hash(tx)]])
    const raw = object(result.value) as RpcReceipt
    requireFact(raw.transactionHash === tx, 'RECEIPT_HASH')
    const { number, at, hash: blockHash } = await this.block(hexInt(raw.blockNumber))
    return decodeReceipt(raw, { number, at, hash: blockHash }, registry, result.ref)
  }
  // Search by holder rather than current exchange address. Unknown token
  // contracts must remain visible to the reviewer. A range result still
  // requires independent coverage checks for silent provider truncation.
  async discover(
    wallet: string,
    start: number,
    end: number,
    generation: string,
    span = 2000,
    cap = 1000,
  ) {
    if (!this.ready) await this.network()
    integer(start)
    integer(end, start)
    integer(span, 1)
    integer(cap, 1)
    const filters = walletFilters(wallet)
    const found = new Map<string, Log>(),
      proofs = new Set<string>()
    const fork = this.source.archive.forkVersion(end)
    const key = digest(
      canonical(['discover', generation, this.host, wallet, start, end, span, cap, fork]),
    )
    const search = async (first: number, last: number, filter: number): Promise<void> => {
      const id = [first, last, filter].join('/')
      const prior = this.source.archive.savedPage(key, id)
      let response: { value: unknown; ref: string } | undefined
      let overflow: string | undefined
      try {
        response = await this.source.rpc(
          this.host,
          ['eth_getLogs', [{ fromBlock: hex(first), toBlock: hex(last), topics: filters[filter] }]],
          'B',
          prior?.artifact,
        )
      } catch (e) {
        if (!(e instanceof SourceFailure && e.message === 'RPC_RANGE' && e.ref) || first === last) throw e
        overflow = e.ref
      }
      if (!response || (Array.isArray(response.value) && response.value.length >= cap)) {
        requireFact(first < last, 'BLOCK_LOG_LIMIT')
        // Persist the split, not a successful page. A restart must not spend
        // the entire remaining budget rediscovering the same range limits.
        if (!prior) this.source.archive.savePage(key, id, 'split', response?.ref ?? overflow!)
        else requireFact(prior.next === 'split', 'CORRUPT_SPLIT')
        const mid = Math.floor((first + last) / 2)
        await search(first, mid, filter)
        await search(mid + 1, last, filter)
        return
      }
      requireFact(Array.isArray(response.value) && (!prior || prior.next === null), 'LOG_PAGE')
      const local = new Set<string>()
      for (const event of response.value) {
        const log = object(event) as Log
        const height = hexInt(log.blockNumber)
        const topicsMatch = matchesFilter(log, filters[filter])
        requireFact(!log.removed && height >= first && height <= last && topicsMatch, 'LOG_FILTER')
        const eventId = hash(log.transactionHash) + '/' + hexInt(log.logIndex)
        const old = found.get(eventId)
        requireFact(!local.has(eventId) && (!old || canonical(old) === canonical(log)), 'LOG_CONFLICT')
        local.add(eventId)
        found.set(eventId, log)
      }
      if (!prior) this.source.archive.savePage(key, id, null, response.ref)
      proofs.add(response.ref)
    }
    for (let from = start; from <= end; from += span)
      for (let i = 0; i < filters.length; i++) await search(from, Math.min(end, from + span - 1), i)
    requireFact(this.source.archive.forkVersion(end) === fork, 'REORG')
    return {
      logs: [...found.values()],
      transactions: [...new Set([...found.values()].map((x) => x.transactionHash))],
      proofs: [...proofs],
    }
  }
}

// Include inactive holdings from a prior proven inventory. Never infer that
// a wallet had no starting positions from its in-period activity.
export function discoverAssets(opening: Balance[], receipts: Receipt[], wallet: string) {
  const tokens = new Set(opening.filter((b) => isToken(b.asset)).map((b) => b.asset))
  const seen = new Set<string>(),
    issuers = new Map<string, string>()
  for (const r of receipts)
    for (const m of r.transfers) {
      if (m.from !== wallet && m.to !== wallet) continue
      const key = movementKey(137, r.tx, m)
      requireFact(!seen.has(key), 'DUPLICATE_TRANSFER')
      seen.add(key)
      if (isToken(m.asset)) {
        bindIssuer(issuers, m.asset, m.contract)
        tokens.add(m.asset)
      }
    }
  return [...tokens].sort()
}

// Blockscout is a cross-check only. Its node/operator independence must be
// established separately, and an unfinished response never qualifies.
export function indexDifference(wallet: string, receipt: Receipt, body: string) {
  const p = object(lossless(body))
  requireFact(p.next_page_params === null && Array.isArray(p.items), 'INDEX_TRUNCATED')
  const reported = new Map<string, bigint>(),
    observed = new Map<string, bigint>()
  const movement = (
    map: Map<string, bigint>,
    contract: string,
    id: string,
    from: string,
    to: string,
    q: string,
  ) => {
    if (from !== wallet && to !== wallet) return
    const key = [contract, id, from, to, q].join('/')
    add(map, key, 1n)
  }
  for (const m of receipt.transfers)
    movement(observed, m.contract, isCash(m.asset) ? '' : m.asset, m.from, m.to, m.quantity)
  for (const item of p.items) {
    const row = object(item),
      token = object(row.token),
      total = object(row.total)
    requireFact(
      hash(field(row.transaction_hash).toLowerCase()) === receipt.tx &&
        ['ERC-20', 'ERC-1155'].includes(field(token.type)),
      'INDEX_SCHEMA',
    )
    const quantity = atoms(field(total.value), false)
    movement(
      reported,
      address(field(token.address_hash ?? token.address).toLowerCase()),
      token.type === 'ERC-20' ? '' : field(total.token_id),
      address(field(object(row.from).hash).toLowerCase()),
      address(field(object(row.to).hash).toLowerCase()),
      String(quantity),
    )
  }
  return differences(observed, reported)
}
