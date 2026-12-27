import assert from 'node:assert/strict'
import { test } from 'node:test'
import { zeroHash, type Hash } from 'viem'
import {
  createDelegateClient,
  type DelegateIntent,
  type DelegatePlan,
  type DelegatePolicy,
} from '../../packages/agent-client/delegate'
import {
  delegateEntries,
  delegateUnresolved,
  dismissDelegate,
  reconcileDelegate,
  requestDelegate,
} from '../../src/v31/wallet-checkout'
import { configureData } from '../../src/v31/contracts/calls'
import { encodePolicy } from '../../src/v31/delegate/guards'
import type { Provider } from '../../src/web3/client'
import { browser, slug, random } from './browser'

const replacement = ('0x' + '1'.repeat(64)) as Hash
test('browser delegate approvals and recovery against an isolated Vibenet replica', async (t) => {
  const { stored, state, provider, send, session, mine, target, owner, other, held } = await browser(t)
  const sdk = createDelegateClient(slug)
  const entries = () => delegateEntries(slug, owner)
  const deploy = { action: 'deploy', from: owner } as const
  const original = await sdk.prepare(deploy)
  const trigger = (
    wallet: Provider,
    intent: DelegateIntent = deploy,
    plan: DelegatePlan = original,
    done = () => {
      ++state.prompted
    },
  ) => requestDelegate(slug, wallet, session, intent, plan, () => state.valid, done)
  const unused = provider(async () => assert.fail('must not prompt the wallet'))
  const accepted = provider((tx) => send(owner, tx.data, tx.to))
  await t.test(
    'checks login, account, plan contents, chain and exact series before a prompt',
    async () => {
      assert.deepEqual(entries(), [])
      assert.throws(() => delegateEntries('local', owner))
      await assert.rejects(trigger(unused, deploy, { ...original, slug: 'v3' }), { code: 'WRONG_SERIES' })
      await assert.rejects(
        trigger(unused, deploy, { ...original, transaction: { ...original.transaction, to: other } }),
        { code: 'INVALID_FIELDS' },
      )
      await assert.rejects(
        trigger(unused, deploy, { ...original, transaction: { ...original.transaction, data: '0x' } }),
        { code: 'TRANSACTION_MISMATCH' },
      )
      await assert.rejects(trigger(unused, deploy, { ...original, feeWei: '1' }))
      state.connected = other
      await assert.rejects(trigger(unused), /account/)
      state.connected = owner
      const network = state.network
      state.network = '0x1'
      await assert.rejects(trigger(unused), /chain/)
      state.network = network
      state.logoutOn = state.sessionReads + 2
      await assert.rejects(trigger(unused), /expired/)
      state.logoutOn = 0
      state.valid = false
      await assert.rejects(trigger(unused), { code: 'SESSION_CHANGED' })
      state.valid = true
      target.addEventListener(
        'px:v31:delegate:activity',
        () => {
          state.valid = false
        },
        { once: true },
      )
      await assert.rejects(trigger(unused), { code: 'SESSION_CHANGED' })
      state.valid = true
      assert.deepEqual(entries(), [])
      assert.equal(state.sendCount, 0)
      assert.equal(state.prompted, 0)
      assert.equal(held.size, 0)
    },
  )
  await t.test(
    'fails closed on quota errors, rolls back explicit 4001 and retains unknown sends',
    async () => {
      state.blocked = true
      await assert.rejects(trigger(unused), { code: 'STORAGE' })
      state.blocked = false
      assert.equal(state.sendCount, 0)
      await assert.rejects(
        trigger(
          provider(async () => {
            throw { code: 4001 }
          }),
        ),
        { code: 'REJECTED' },
      )
      assert.deepEqual(entries(), [])
      const waiting = Promise.withResolvers<unknown>()
      const prompted = Promise.withResolvers<void>()
      const first = trigger(
        provider(() => waiting.promise),
        deploy,
        original,
        () => prompted.resolve(),
      )
      await assert.rejects(trigger(unused), { code: 'PENDING' })
      await prompted.promise
      assert.equal(entries()[0].status, 'unknown')
      waiting.reject(Error('provider disconnected'))
      await assert.rejects(first, { code: 'PENDING' })
      const [row] = entries()
      assert(delegateUnresolved(row))
      await assert.rejects(dismissDelegate(slug, row), { code: 'PENDING' })
      await assert.rejects(trigger(unused), { code: 'PENDING' })
      const key = [...stored.keys()].find((x) => !x.endsWith(':created'))!
      const raw = stored.get(key)!
      stored.set(key, raw.replace('"unknown"', '"dismissed"'))
      assert.throws(entries, { code: 'STORAGE' })
      stored.delete(key)
      assert.throws(entries, { code: 'STORAGE' })
      stored.set(key, raw)
      await mine(121)
      await dismissDelegate(slug, row)
      assert.equal(entries()[0].status, 'dismissed')
      await assert.rejects(dismissDelegate(slug, row), { code: 'PENDING' })
      await assert.rejects(trigger(unused), { code: 'STALE_BLOCK' })
    },
  )
  const retry = await sdk.prepare(deploy)
  const failed = await trigger(
    provider((tx) => send(owner, tx.data, tx.to, 350000n)),
    deploy,
    retry,
  )
  assert.equal(failed.saved, true)
  assert.equal(failed.record.status, 'pending')
  await assert.rejects(reconcileDelegate(slug, failed.record, failed.record.hash!), {
    code: 'RECEIPT_PENDING',
  })
  await mine()
  assert.equal((await reconcileDelegate(slug, failed.record, failed.record.hash!)).status, 'failed')
  await assert.rejects(trigger(unused, deploy, retry), { code: 'STALE_QUOTE' })
  const create = await sdk.prepare(deploy)
  let actual: Hash = zeroHash
  const result = await trigger(
    provider(async (tx) => {
      actual = await send(owner, tx.data, tx.to)
      return replacement
    }),
    deploy,
    create,
    () => {
      throw Error('UI closed while waiting')
    },
  )
  assert(result.saved)
  assert.equal(result.record.hash, replacement)
  await mine()
  await assert.rejects(reconcileDelegate(slug, result.record, failed.record.hash!), {
    code: 'RECEIPT_MISMATCH',
  })
  await assert.rejects(dismissDelegate(slug, result.record), { code: 'PENDING' })
  const deployed = await reconcileDelegate(slug, result.record, actual)
  assert.equal(deployed.status, 'confirmed')
  const wallet = deployed.wallet
  assert(wallet)
  await assert.rejects(trigger(unused, deploy, await sdk.prepare(deploy)), { code: 'ALREADY_DEPLOYED' })
  await assert.rejects(reconcileDelegate(slug, result.record, actual), { code: 'PENDING' })
  assert.equal(entries()[0].receipt?.wallet, wallet)
  assert.equal(entries()[0].hash, actual)
  await t.test(
    'surfaces the wallet hash if persistence fails and recovers using the prior unknown row',
    async () => {
      const intent = { action: 'faucet', from: owner, wallet, expectedNonce: '0' } as const
      const plan = await sdk.prepare(intent)
      const result = await trigger(
        provider(async (tx) => {
          const hash = await send(owner, tx.data, tx.to)
          state.blocked = true
          return hash
        }),
        intent,
        plan,
      )
      assert.equal(result.saved, false)
      state.blocked = false
      assert.equal(entries()[0].status, 'unknown')
      await mine()
      await assert.rejects(reconcileDelegate(slug, result.record, zeroHash), { code: 'RECEIPT_MISMATCH' })
      const confirmed = await reconcileDelegate(slug, result.record, result.record.hash!)
      assert.equal(confirmed.amountMicro, '10000000000')
      assert.equal(entries()[0].status, 'confirmed')
    },
  )
  await t.test(
    'an owner review is invalid after changing policy and cannot sign arbitrary replacement data',
    async () => {
      const policy: DelegatePolicy = {
        agent: other,
        yesIds: [3],
        noIds: [],
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        budgetMicro: '8000000',
        dailyMicro: '8000000',
        maxRiskMicro: '6000000',
        perTradeMicro: '5000000',
        maxBuyBps: 6000,
        minSellBps: 4000,
        maxSlippageBps: 100,
      }
      const ownerIntent = { from: owner, wallet, expectedNonce: '0' }
      const configure = { ...ownerIntent, action: 'configure', policy } as const
      const plan = await sdk.prepare(configure)
      const count = state.sendCount
      await assert.rejects(
        trigger(unused, { ...configure, policy: { ...policy, agent: random() } }, plan),
        { code: 'TRANSACTION_MISMATCH' },
      )
      await send(owner, configureData(encodePolicy({ ...policy, agent: random() }, 25)), wallet)
      await assert.rejects(trigger(unused, configure, plan), { code: 'NONCE_CHANGED' })
      assert.equal(state.sendCount, count)
      const revoke = { action: 'revoke', ...ownerIntent, expectedNonce: '1' } as const
      const next = await sdk.prepare(revoke)
      const record = await trigger(accepted, revoke, next)
      assert.equal(record.saved, true)
      await mine()
      assert.equal(
        (await reconcileDelegate(slug, record.record, record.record.hash!)).status,
        'confirmed',
      )
      assert.equal((await sdk.read(wallet)).policy, null)
    },
  )
})
