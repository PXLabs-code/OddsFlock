import {
  isAddressEqual,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Address,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Control } from '../v31-keeper/control'
import { check, type Job } from '../v31-keeper/policy'
import { fromKeeper, prepare, tip } from './anchor'
import { persist, pendingFile } from './files'
import {
  calldata,
  checkContext,
  official,
  phase,
  plans,
  type Context,
  type Round,
  type Spec,
} from './plan'
import { accountLimit, perCall, priceCap, priority, type Pending } from './verify'

// No generic calldata argument or address parameter. The caller identifies
// one of four fixed jobs and a directory of independently verifiable receipts.
export function rollSigner(ctx: Context, ctl: Control, keeperPath: string) {
  checkContext(ctx)
  const key = privateKeyToAccount(generatePrivateKey())
  const from = key.address
  check(
    ![ctx.factory, ctx.oracle, ctx.signer, ctx.publisher].some((a) => isAddressEqual(a, from)),
    'UNSAFE_SENDER',
  )
  let funded = false,
    requested = false,
    billed = 0n,
    nonce = 0
  let outstanding: string | undefined, first: Round | undefined
  const anchors = new Map<string, Awaited<ReturnType<typeof fromKeeper>>>()
  async function authorize(round: Round, index: number) {
    check(index === 0 || index === 1, 'INVALID_JOB')
    const spec = plans(ctx, round)[index]
    const clock = await tip(ctx)
    check(phase(spec, clock.seconds, clock.wall) === 'ready', 'OUTSIDE_WINDOW')
    ctl.guard()
    anchors.set(spec.slug, await fromKeeper(ctx, spec, keeperPath))
  }
  async function account() {
    const [balance, code, latest, pending] = await Promise.all([
      ctx.client.getBalance({ address: from }),
      ctx.client.getCode({ address: from }),
      ctx.client.getTransactionCount({ address: from, blockTag: 'latest' }),
      ctx.client.getTransactionCount({ address: from, blockTag: 'pending' }),
    ])
    check(!code && latest === nonce && pending === nonce && nonce < 4, 'NONCE_CHANGED')
    return balance
  }
  async function fund(spec: Spec) {
    if (funded) return
    ctl.guard()
    if (!requested) {
      check((await account()) === 0n, 'NONEMPTY_ACCOUNT')
      const tasks: Job[] = plans(ctx, spec.round).map(({ source: s }) => ({
        target: { slug: s.slug, net: s.net, ids: [s.id], origin: s.origin },
        id: s.id,
      }))
      ctl.journal.markFaucet(tasks, from)
      requested = true
      ctl.emit('roll_funding_reserved', { from, round: spec.round })
      ctl.guard()
      if (ctx.chainId === 31337) await ctx.fund(from)
      else {
        check(ctx === official, 'UNSUPPORTED_FACTORY')
        let ok = false
        try {
          const response = await fetch('https://api.vibes.base.org/api/vibenet/faucet/drip', {
            method: 'POST',
            body: JSON.stringify({ address: from }),
            headers: { 'content-type': 'application/json' },
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
            signal: AbortSignal.any([AbortSignal.timeout(25000), ctl.signal]),
          })
          ok = response.ok
          await response.body?.cancel()
        } catch {
          /* Reconcile by balance, never repeat the request. */
        }
        if (!ok) ctl.alert('FAUCET_RESPONSE_UNCERTAIN')
      }
    }
    for (const wait of [0, 2, 4, 8, 15]) {
      if (wait) await ctl.pause(wait * 1000)
      if ((await account()) >= accountLimit) {
        funded = true
        return
      }
    }
    check(false, 'FAUCET_NOT_CONFIRMED')
  }
  function confirm(sender: Address, hash: string, used: bigint) {
    if (!isAddressEqual(sender, from) || !outstanding) return
    check(outstanding === hash && used > 0n && billed + used <= accountLimit, 'BUDGET_EXCEEDED')
    billed += used
    outstanding = undefined
  }
  async function submit(round: Round, index: number) {
    check(index === 0 || index === 1, 'INVALID_JOB')
    const spec = plans(ctx, round)[index]
    check(
      !outstanding &&
        ((nonce === index && (!first || first === round)) ||
          (first === 'hourly' && round === 'weekly' && nonce === index + 2)),
      'INVALID_SEQUENCE',
    )
    const now = await tip(ctx)
    check(phase(spec, now.seconds, now.wall) === 'ready', 'OUTSIDE_WINDOW')
    const evidence = anchors.get(spec.slug)
    check(evidence, 'MISSING_RECEIPTS')
    ctl.guard()
    await fund(spec)
    const [{ data, gas: estimate, gasPriceWei, gasLimit }, balance] = await Promise.all([
      prepare(ctx, spec, evidence, from),
      account(),
    ])
    const gas = (estimate * 110n + 99n) / 100n + 4000n
    const maxFeePerGas = gasPriceWei * 2n + priority
    check(
      gas > 4000n &&
        gas <= gasLimit &&
        gas <= perCall &&
        gasPriceWei > 0n &&
        maxFeePerGas <= priceCap &&
        gas * maxFeePerGas <= balance &&
        billed + gas * maxFeePerGas <= accountLimit,
      'FEE_CAP',
    )
    check(data === calldata(spec, evidence), 'ROLL_INPUT_MISMATCH')
    const fresh = await tip(ctx)
    check(phase(spec, fresh.seconds, fresh.wall) === 'ready', 'OUTSIDE_WINDOW')
    ctl.guard()
    const raw = await key.signTransaction({
      type: 'eip1559',
      chainId: ctx.chainId,
      to: ctx.factory,
      nonce,
      gas,
      maxFeePerGas,
      maxPriorityFeePerGas: priority,
      data,
      value: 0n,
    })
    const signed = parseTransaction(raw)
    check(
      raw.startsWith('0x02') &&
        signed.type === 'eip1559' &&
        signed.chainId === ctx.chainId &&
        signed.to &&
        isAddressEqual(signed.to, ctx.factory) &&
        signed.nonce === nonce &&
        signed.data === data &&
        (signed.value ?? 0n) === 0n &&
        signed.gas === gas &&
        signed.maxFeePerGas === maxFeePerGas &&
        signed.maxPriorityFeePerGas === priority &&
        !signed.accessList?.length &&
        isAddressEqual(
          await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` }),
          from,
        ),
      'ENVELOPE_MISMATCH',
    )
    const hash = keccak256(raw)
    const pending: Pending = { slug: spec.slug, hash, from, nonce, inputHash: keccak256(data), evidence }
    ctl.guard()
    persist(pendingFile(ctl.journal.dir, spec.slug), pending)
    outstanding = hash
    first ??= round
    ctl.emit('roll_reserved', {
      series: spec.slug,
      hash,
      from,
      nonce,
      gas: String(gas),
      maxFeePerGas: String(maxFeePerGas),
    })
    ctl.guard()
    nonce++
    let ok = false
    try {
      ok =
        (await ctx.client.request(
          { method: 'eth_sendRawTransaction', params: [raw] },
          { retryCount: 0 },
        )) === hash
    } catch {
      /* The durable hash is the only transaction that may be checked. */
    }
    if (!ok) ctl.alert('BROADCAST_UNCERTAIN')
    if (ctx.chainId === 31337) await ctx.mine()
    return pending
  }
  return Object.freeze({ authorize, submit, confirm })
}
