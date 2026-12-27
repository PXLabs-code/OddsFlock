// One fixed, interactive Vibenet rehearsal. This module neither loads credentials
// nor accepts a chain, arbitrary destination, calldata or quantity from the shell.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { createDelegateClient } from '../../packages/agent-client/delegate'
import { client, original, progress, readOnly, snapshot } from '../v31-launch/network'
import { view, priorState, checkLedger, refusal } from './check'
import { verify, marketStatus } from './verify'
import {
  slug,
  metadata,
  marketSeries,
  mode,
  ledger,
  file,
  operations,
  accountNonce,
  usesAgent,
  checksFor,
  parties,
  request,
  trade,
  cutoff,
  firstCheck,
  stopAt,
  type Journal,
  type Step,
} from './policy'

const unix = () => Math.floor(Date.now() / 1000)
async function awaitSettlement() {
  while (unix() < stopAt - 90) {
    if (unix() >= firstCheck) {
      const m = await readOnly('settlement', marketStatus, 2).catch(() => undefined)
      if (m?.result === 'YES' || m?.result === 'NO') {
        progress({
          result: m.result,
          priceE8: m.priceE8,
          proofHash: m.proofHash,
          sourceMarketId: m.sourceMarketId,
        })
        return true
      }
    }
    const seconds = Math.min(
      unix() >= firstCheck ? 30 : Math.min(600, firstCheck - unix()),
      stopAt - 90 - unix(),
    )
    if (seconds < 1) break
    progress({ holding: 5, waitSeconds: seconds, stopAt })
    await delay(seconds * 1000)
  }
  return false
}

async function main() {
  const action = mode(process.argv.slice(2))
  if (action === 'verify') return verify()
  if (action === 'write') assert(process.stdin.isTTY, 'Require an interactive recovery console')
  const series = marketSeries()
  const sdk = createDelegateClient(slug)
  const tip = await readOnly('source chain', original)
  const market = await readOnly('pinned BTC market', marketStatus)
  const quote =
    market.status === 'open' && market.closesAt > Number(tip.timestamp) + 10
      ? await readOnly('8 YES', () => sdk.quote(trade('buy')))
      : undefined
  progress({
    mode: action,
    edition: metadata,
    market,
    buyQuoteMicro: quote?.amountMicro,
    firstCheck,
    stopAt,
  })
  if (action === 'read') return
  assert(quote && Number(tip.timestamp) < cutoff - 1800 && unix() < cutoff - 1800)
  assert(BigInt(quote.amountMicro) >= 3200000n && BigInt(quote.amountMicro) <= 4800000n)
  const { ephemeral, guardedRead } = await import('../v31-launch/signer')
  const owner = ephemeral(),
    agent = ephemeral()
  // Keep only the replacement address. It is never funded or used for signing.
  const who = parties(owner.from, agent.from, privateKeyToAccount(generatePrivateKey()).address)
  const journal: Journal = {
    edition: metadata,
    accounts: who,
    steps: [],
    phase: 'staging',
    ledger: ledger([]),
  }
  await writeFile(file, JSON.stringify(journal) + '\n', { flag: 'wx', mode: 0o600 })
  const save = () => guardedRead('persist public evidence', () => snapshot(file, journal))
  const ctx = view(series.net, client)
  progress({ file, accounts: who })
  await owner.once(15000000000000000n)
  await agent.once(5000000000000000n)
  for (const [i, op] of operations.entries()) {
    assert(i === journal.steps.length)
    if (op === 'claim') {
      if (!(await awaitSettlement())) {
        journal.phase = 'timed-out'
        await save()
        progress({ phase: journal.phase, ledger: journal.ledger })
        process.exitCode = 2
        return
      }
      journal.phase = 'staging'
    }
    const sender = usesAgent(op) ? agent : owner
    const end = i < 7 ? cutoff - 120 : stopAt
    assert(unix() < end)
    const { intent, plan, tx } = await guardedRead('unsigned review ' + op, async () => {
      const total =
        op === 'buy' || op === 'sell'
          ? (await sdk.quote(trade(op))).amountMicro
          : op === 'withdraw'
            ? journal.ledger.walletMicro
            : undefined
      const intent = request(op, who, total)
      const plan = await sdk.prepare(intent)
      priorState(who, journal.steps, plan.state)
      if (op === 'claim') assert(plan.market?.result === 'YES' || plan.market?.result === 'NO')
      const tx = await sdk.preflight(intent, plan)
      assert(
        tx.from === sender.from &&
          tx.chainId === 84538453 &&
          tx.to === (op === 'deploy' ? undefined : who.wallet) &&
          tx.value === '0x0',
      )
      assert(BigInt(plan.feeWei) <= 5000000000000000n && plan.expiresAt > unix() + 6)
      return { intent, plan, tx }
    })
    journal.pending = { operation: op }
    await save()
    assert(unix() < end && plan.expiresAt > unix() + 4)
    // No retry around this call. The guarded signer looks up the exact hash
    // when submission is uncertain and never resends the transaction.
    const record = await sender.send(op, tx.data, tx.to)
    assert(record.nonce === accountNonce(op) && record.inputHash === plan.inputHash)
    journal.pending.record = record
    await save()
    const receipt = await guardedRead('SDK receipt ' + op, async () => {
      const r = await sdk.receipt(intent, plan, record.hash)
      assert(r.wallet === who.wallet && r.status === 'confirmed' && BigInt(r.confirmations) >= 3n)
      return r
    })
    const step: Step = { intent, plan, record, receipt, checks: [] }
    for (const test of checksFor(op)) {
      const result = await guardedRead('read-only rejection ' + test, () =>
        refusal(ctx, who, record, test, true),
      )
      step.checks.push(result)
      progress({ denied: result })
    }
    journal.steps.push(step)
    journal.ledger = ledger(journal.steps)
    delete journal.pending
    if (op === 'revoke') journal.phase = 'holding'
    if (op === 'withdraw') journal.phase = 'complete'
    if (journal.phase !== 'staging')
      await guardedRead('balance verification', () => checkLedger(ctx, who, journal.steps))
    await save()
    progress({ step: op, phase: journal.phase, hash: record.hash, ledger: journal.ledger })
  }
}

main().catch((e: unknown) => {
  progress({
    operation: 'wallet drill stopped',
    category: e instanceof Error ? e.name : 'unknown',
    notice: 'Check the journal and recorded transaction hash. Do not resubmit.',
  })
  process.exitCode = 1
})
