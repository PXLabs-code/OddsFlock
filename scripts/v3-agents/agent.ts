// Spawned by run.ts. This process owns exactly one ephemeral test address.
// All sockets are restricted to the controller's private HTTP server and Anvil.
import assert from 'node:assert/strict'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { type Address } from 'viem'
import type { V3Network } from '../../src/v3/config'
import { isOracleAsset, verifyProof } from '../../src/v3/oracle'
import { agents, decide, marketCount, type Agent } from './strategies'
import { connect } from './transport'
import { controlledSigner, type Execution } from './sign'

export type Command =
  | { kind: 'start'; origin: string; network: V3Network }
  | { kind: 'trade'; pass: number }
  | { kind: 'settle'; ids: number[] }
  | { kind: 'claim' }
  | { kind: 'report' }

export type Report = {
  name: Agent
  address: Address
  firstTradeMs: number
  count: number
  gasWei: string
  grossMicro: string
  netBuyMicro: string
  finalBalanceMicro: string
  requests: Record<string, number>
}
export type Reply = { address?: Address; entries?: Execution[]; summary?: Report; error?: string }

const role = process.argv[2] as Agent
assert(
  agents.includes(role) && process.send && process.connected,
  'Use the isolated acceptance controller',
)
const wallet = privateKeyToAccount(generatePrivateKey())
const from = wallet.address
type Actor = Awaited<ReturnType<typeof start>>
let actor: Actor | undefined
let running = false

async function start({ origin, network }: Extract<Command, { kind: 'start' }>) {
  const { call, stats } = await connect(role, origin, network)
  const { execute, report } = await controlledSigner(role, network, wallet, call)
  const discovery = await call('markets', { status: 'open' })
  assert.equal(discovery.markets.length, marketCount)
  const previous = new Map<number, number>()
  let firstTradeMs = 0
  let round = 0

  async function act(command: Exclude<Command, { kind: 'start' }>): Promise<Reply> {
    const entries: Execution[] = []
    if (command.kind === 'trade') {
      assert.equal(command.pass, round++)
      const { markets } = await call('markets', { status: 'open' })
      assert.equal(markets.length, marketCount)
      for (const m of [...markets].sort((a, b) => a.marketId - b.marketId)) {
        const { positions, nonce } = await call('portfolio', { from, marketId: m.marketId })
        const p = positions.find((p) => p.marketId === m.marketId)
        assert(!p?.claimed)
        const inventory = { yes: Number(p?.yes ?? 0), no: Number(p?.no ?? 0) }
        const order = decide(role, command.pass, m, markets, inventory, previous.get(m.marketId))
        previous.set(m.marketId, m.yesBps)
        const quote = await call('quote', order)
        assert.equal(quote.beforeYesBps, m.yesBps)
        const amount = quote.amountMicro
        const entry = await execute({
          ...order,
          from,
          expectedMicro: amount,
          limitMicro: amount,
          expectedNonce: nonce,
        })
        if (!firstTradeMs) {
          // Includes process boot, connection, faucet, quote, signing, mining,
          // fetching the receipt over HTTP and independent RPC checks.
          firstTradeMs = Math.ceil(process.uptime() * 1000)
          assert(firstTradeMs <= 600_000, 'Exceeded 10 minutes to first trade')
        }
        entries.push(entry)
      }
    } else if (command.kind === 'settle') {
      for (const marketId of command.ids) {
        const evidence = await call('oracle', { marketId })
        assert(evidence.state === 'ready' || evidence.state === 'shared')
        assert(evidence.sources.length === 3 && isOracleAsset(evidence.asset))
        const proof = evidence.state === 'shared' ? '0x' : evidence.proof
        assert(proof)
        if (proof !== '0x') {
          const observed = await verifyProof(network, evidence.asset, evidence.closesAt, proof)
          assert.equal(observed.priceE8, evidence.priceE8)
        }
        entries.push(await execute({ action: 'settle', marketId, from, proof }))
      }
    } else if (command.kind === 'claim') {
      const { markets } = await call('markets', { status: 'resolved' })
      assert.equal(markets.length, marketCount)
      for (const { marketId } of [...markets].sort((a, b) => a.marketId - b.marketId)) {
        entries.push(await execute({ action: 'claim', marketId, from }))
      }
    } else {
      const funds = await call('portfolio', { from })
      assert.equal(funds.positions.length, marketCount)
      assert(funds.positions.every((p) => p.claimed))
      assert.equal(funds.nonce, String(round * marketCount))
      assert(firstTradeMs > 0)
      return {
        summary: {
          name: role,
          address: from,
          firstTradeMs,
          ...report(),
          finalBalanceMicro: funds.balanceMicro,
          requests: stats,
        },
      }
    }
    return { entries }
  }
  return { act, faucet: await execute({ action: 'faucet', from }) }
}

async function handle(command: Command): Promise<Reply> {
  if (command.kind === 'start') {
    assert(!actor)
    actor = await start(command)
    return { entries: [actor.faucet] }
  }
  assert(actor)
  return actor.act(command)
}
process.on('message', async (command: Command) => {
  if (running) process.exit(2)
  running = true
  let reply: Reply
  try {
    reply = await handle(command)
  } catch (e) {
    // Surface a short diagnostic, never an entire serialized RPC request.
    const err = e as Error
    const where =
      err.stack
        ?.split('\n')
        .find((s) => s.includes('/v3-agents/'))
        ?.trim() || ''
    const error = err.message.slice(0, 180).replace(/0x[a-f\d]{40,}/gi, '[hex]')
    reply = { error: role + ' ' + command.kind + ' ' + err.name + ' ' + error + ' ' + where }
  }
  running = false
  process.send?.(reply)
})
process.send({ address: from })
