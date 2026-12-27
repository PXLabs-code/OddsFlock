import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { isAddressEqual, recoverTransactionAddress, type Address, type LocalAccount } from 'viem'
import { client, original, network, progress } from '../v31-launch/network'
import { assertIdentity, beforeGrant, inspectPending } from './chain'
import { nextCall, now, viaAgent } from './plan'
import { checkDeadline, fees, safeRead, submitOnce, type State } from './safety'

// Exactly one faucet request to a preflighted, new gas-only account.
// A lost HTTP response is reconciled by reading the balance, not another drip.
export async function gasOnce(address: Address, minimum: bigint) {
  assert(minimum > 0n && minimum <= 45_000_000_000_000_000n)
  await safeRead('new account', async () => {
    await original()
    const [balance, nonce, code] = await Promise.all([
      client.getBalance({ address }),
      client.getTransactionCount({ address, blockTag: 'pending' }),
      client.getCode({ address }),
    ])
    assert(balance === 0n && nonce === 0 && !code)
  })
  let ok = false
  try {
    const response = await fetch('https://api.vibes.base.org/api/vibenet/faucet/drip', {
      method: 'POST',
      body: JSON.stringify({ address }),
      headers: { 'content-type': 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: AbortSignal.timeout(25000),
    })
    ok = response.ok
    await response.body?.cancel()
  } catch {}
  progress({ event: 'faucet_requested', address, ok })
  await safeRead(
    'faucet receipt',
    async () => {
      const balance = await client.getBalance({ address })
      if (balance < minimum) throw Error('NO_TEST_GAS')
      progress({ event: 'gas_available', address, balance })
    },
    9,
  )
}

export async function readPending(state: State) {
  const p = state.pending
  assert(p)
  return safeRead(
    'confirm exact hash',
    async () => {
      const rec = await client.getTransactionReceipt({ hash: p.hash })
      const head = await network()
      if (head.number < rec.blockNumber + 2n) throw Error('WAIT_FOR_DEPTH')
      return inspectPending(state.report, p)
    },
    9,
  )
}

export async function submit(
  state: State,
  operator: LocalAccount,
  agent: LocalAccount,
  save: () => Promise<void>,
  signal: AbortSignal,
) {
  const r = state.report
  assert(state.pending === null && r.status === 'running')
  const plan = nextCall(r)
  const account = viaAgent(plan.kind) ? agent : operator
  assert.equal(account.address, plan.from)
  await beforeGrant(r, plan)
  const tx = { to: plan.to, data: plan.data, value: 0n, nonce: plan.nonce }
  const fee = await safeRead('preflight ' + plan.kind, async () => {
    const block = await network()
    const clock = Number(block.timestamp)
    assert(Math.abs(clock - now()) < 15)
    checkDeadline(r, plan, clock)
    if (plan.kind === 'oracle') await original()
    else await assertIdentity(r, block.number, plan.kind === 'deploy')
    const [estimate, price, nonce, balance] = await Promise.all([
      client.estimateGas({ ...tx, account: plan.from }),
      client.getGasPrice(),
      client.getTransactionCount({ address: plan.from, blockTag: 'pending' }),
      client.getBalance({ address: plan.from }),
    ])
    return fees({ estimate, price, nonce, balance, blockGas: block.gasLimit }, plan.nonce, r.receipts)
  })
  checkDeadline(r, plan, now())
  signal.throwIfAborted()
  const raw = await account.signTransaction({ ...tx, ...fee, chainId: 84538453, type: 'eip1559' })
  assert(
    raw.startsWith('0x02') &&
      isAddressEqual(
        await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` }),
        plan.from,
      ),
  )
  assert.deepEqual(nextCall(r), plan)
  const updated = await submitOnce(
    state,
    raw,
    save,
    async (data) => {
      signal.throwIfAborted()
      checkDeadline(r, plan, now())
      return client.request({ method: 'eth_sendRawTransaction', params: [data] }, { retryCount: 0 })
    },
    async () => {
      await pause(1550)
      return readPending(state)
    },
  )
  const end = updated.receipts.at(-1)!
  state.pending = null
  state.report = updated
  await save()
  progress({
    event: 'confirmed',
    round: end.round,
    action: end.kind,
    block: end.block,
    time: end.time,
    hash: end.hash,
    total: updated.receipts.length,
  })
}
