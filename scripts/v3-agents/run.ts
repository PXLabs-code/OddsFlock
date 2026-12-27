// Reproduce the load test with npm run test:v3:agents. It never signs for a
// configured account or exposes a signer API. Only --record changes the checked-in evidence.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { abi } from '../../src/v3/contract'
import type { Command, Reply, Report } from './agent'
import type { Execution } from './sign'
import { agents, marketCount, passes, type Agent } from './strategies'
import { startFixture } from '../../tests/v3-harness/fixture'
import { genesis } from '../../tests/v3-harness/ledger'
import { archiveName, summaryName, compress, readArchive, type Header } from './evidence'
import { replay } from './replay'

function spawnAgent(name: Agent) {
  const processHandle = fork('scripts/v3-agents/agent.ts', [name], {
    env: { PATH: process.env.PATH, NODE_ENV: 'test', NO_PROXY: '127.0.0.1' },
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    serialization: 'advanced',
  })
  async function receive(command?: Command): Promise<Reply> {
    const cancel = new AbortController()
    const timer = setTimeout(() => cancel.abort(), 90_000)
    try {
      if (!processHandle.connected) throw Error(name + ' closed')
      const next = once(processHandle, 'message', { signal: cancel.signal })
      const end = once(processHandle, 'exit', { signal: cancel.signal }).then(() => {
        throw Error(name + ' exited before reply')
      })
      if (command) processHandle.send(command)
      const [reply] = (await Promise.race([next, end])) as [Reply]
      if (reply.error) throw Error(reply.error)
      return reply
    } finally {
      clearTimeout(timer)
      cancel.abort()
    }
  }
  return {
    name,
    id: processHandle.pid,
    boot: receive(),
    ask: receive,
    async stop() {
      if (processHandle.exitCode !== null || processHandle.signalCode) return
      const exited = once(processHandle, 'exit')
      processHandle.kill('SIGTERM')
      await exited
    },
  }
}

async function main() {
  const args = process.argv.slice(2)
  assert(
    args.length === 0 || (args.length === 1 && ['--smoke', '--record'].includes(args[0])),
    'Use no args, --smoke or --record',
  )
  const smoke = args[0] === '--smoke'
  // The momentum strategy trims on the fourth checkpoint. Always exercise a sale.
  const iterations = smoke ? 4 : passes
  const start = performance.now()
  const createdAt = new Date().toISOString()
  const fixture = await startFixture()
  const actors = agents.map(spawnAgent)
  const entries: Execution[] = []
  const reports: Report[] = []
  async function issue(actor: (typeof actors)[number], task: Command) {
    const { entries: batch } = await actor.ask(task)
    assert(batch?.length)
    entries.push(...batch)
  }
  try {
    assert.equal(new Set(actors.map((a) => a.id)).size, agents.length)
    const boot = await Promise.all(actors.map((a) => a.boot))
    for (const { address } of boot) {
      assert(address)
      await fixture.fund(address)
    }
    for (const actor of actors)
      await issue(actor, { kind: 'start', network: fixture.network, origin: fixture.origin })
    // A deterministic order of independent processes keeps zero-slippage
    // decisions reproducible. The controller cannot sign for any strategy.
    for (let pass = 0; pass < iterations; pass++) {
      for (const actor of actors) await issue(actor, { kind: 'trade', pass })
      console.log('Mined buy/sell receipts', entries.length - agents.length)
    }
    assert.equal(
      entries.filter((r) => r.action === 'buy' || r.action === 'sell').length,
      iterations * marketCount * actors.length,
    )
    await fixture.closeTrading()
    const markets = Array.from({ length: marketCount }, (_, i) => i + 1)
    for (const [i, actor] of actors.entries()) {
      await issue(actor, { kind: 'settle', ids: markets.filter((_, j) => j % actors.length === i) })
    }
    for (const actor of actors) {
      await issue(actor, { kind: 'claim' })
      const { summary } = await actor.ask({ kind: 'report' })
      assert(summary && summary.name === actor.name)
      reports.push(summary)
    }
    assert.equal(
      await fixture.client.readContract({
        address: fixture.network.address,
        abi,
        functionName: 'totalCollateral',
      }),
      0n,
    )
  } finally {
    await Promise.allSettled(actors.map((a) => a.stop()))
    await fixture.stop()
  }
  const header: Header = {
    chainId: 31337,
    genesis,
    signer: fixture.network.signer,
    deployer: fixture.deployments[0].from,
    oracle: fixture.network.oracle,
    markets: fixture.network.address,
    createdAt,
    elapsedMs: Math.ceil(performance.now() - start),
    reports,
    requests: fixture.requests,
  }
  const dir = 'test-results/v3-agents'
  mkdirSync(dir, { recursive: true })
  const path = join(dir, archiveName)
  writeFileSync(path, compress({ header, deployments: fixture.deployments, entries }))
  const proof = readArchive(path)
  const summary = await replay(proof, iterations)
  const json = JSON.stringify(summary, null, 2) + '\n'
  writeFileSync(join(dir, summaryName), json)
  if (args[0] === '--record') {
    assert(!smoke && summary.trades >= 1000)
    mkdirSync('docs/evidence', { recursive: true })
    writeFileSync(join('docs/evidence', archiveName), proof.buffer)
    writeFileSync(join('docs/evidence', summaryName), json)
  }
  console.log(smoke ? 'Smoke only. No release evidence written.' : 'Full run verified.', {
    trades: summary.trades,
    markets: marketCount,
    elapsedMs: header.elapsedMs,
    firstTradeMs: reports.map((r) => r.firstTradeMs),
    bytes: proof.buffer.byteLength,
    sha256: summary.sha256,
  })
}

main().catch((e) => {
  const where =
    e instanceof Error
      ? e.stack?.split('\n').find((s) => /\/(v3-harness|v3-agents)\/.+\.ts:\d+:\d+/.test(s))
      : ''
  console.error(
    String(e)
      .replace(/0x[a-f\d]{40,}/gi, '[hex]')
      .slice(0, 300),
    where?.trim() || '',
  )
  process.exitCode = 1
})
