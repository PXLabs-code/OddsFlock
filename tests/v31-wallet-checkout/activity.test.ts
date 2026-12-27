import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { zeroAddress, zeroHash } from 'viem'
import type { DelegateEntry } from '../../src/v31/wallet-checkout'
import type { DelegateReceipt } from '../../src/v31/delegate/types'
import type { Journal } from '../../scripts/v31-wallet-drill/policy'

// Render the same review facts as the browser using the published, non-secret
// journal. No network client, injected provider or storage is initialized.
function components() {
  const load = createRequire(__filename)
  const original = load.extensions['.css']
  load.extensions['.css'] = () => {}
  try {
    return load(
      '../../src/components/v31/delegate-checkout.tsx',
    ) as typeof import('../../src/components/v31/delegate-checkout')
  } finally {
    if (original) load.extensions['.css'] = original
    else delete load.extensions['.css']
  }
}
const { DelegateFacts, WalletHistory, matchesRecordedReceipt } = components()
const fixture: Journal = JSON.parse(readFileSync('docs/evidence/v31-wallet-btc-hour-a.json', 'utf8'))
const recorded = (i: number): DelegateEntry => {
  const { intent, plan, receipt } = fixture.steps[i]
  return {
    id: String(i),
    time: plan.block.time * 1000,
    intent,
    plan,
    receipt,
    status: receipt.status,
    hash: receipt.hash,
  }
}
const render = (index: number, en: boolean) => {
  const { intent, plan } = recorded(index)
  return renderToStaticMarkup(
    createElement('dl', null, createElement(DelegateFacts, { intent, plan, en })),
  )
}

test('rotation, revocation and partial sale reviews report precise limits, scope, holdings and expiry', () => {
  const { agent, replacement } = fixture.accounts
  const rotation = render(5, true)
  assert(rotation.includes(agent) && rotation.includes(replacement))
  assert.match(rotation, /Previous agent/)
  assert.match(rotation, /New agent/)
  assert.match(rotation, /2026-12-27 10:00:00 UTC/)
  assert.match(rotation, /#3 · YES · BTC ≥ \$49,203\.7/)
  assert.match(rotation, /Used.+Limit.+Remaining/)
  assert.match(rotation, /Total buys<\/th><td>4\.0008<\/td><td>8<\/td><td>3\.9992<\/td>/)
  assert.match(rotation, /Risk ceiling<\/th><td>2\.5005<\/td><td>6<\/td><td>3\.4995<\/td>/)
  const revoke = render(6, false)
  assert.match(revoke, /拟撤销代理/)
  assert(revoke.includes(replacement))
  assert.match(revoke, /未领取的持仓<\/dt><dd>1<\/dd>/)
  assert.match(revoke, /已用.+上限.+剩余/)
  const sell = render(4, false)
  assert.match(sell, /YES × 3/)
  assert.match(sell, /最低回款/)
  assert.match(sell, /授权截止/)
  assert.match(sell, /订单期限/)
  assert.match(sell, /每笔买卖上限/)
})

test('receipt checks bind the exact saved request, outcome, block, wallet, amount and fee', () => {
  for (const [i] of fixture.steps.entries()) {
    const row = recorded(i)
    const r = row.receipt!
    assert(matchesRecordedReceipt(row, { ...r, confirmations: String(BigInt(r.confirmations) + 1n) }))
    const invalid: Partial<DelegateReceipt>[] = [
      { hash: zeroHash },
      { from: zeroAddress },
      { wallet: zeroAddress },
      { markets: zeroAddress },
      { slug: 'other' },
      { inputHash: zeroHash },
      { chainId: 1 },
      { status: 'failed' },
      { amountMicro: '1' },
      { gasPaidWei: '0' },
      { action: r.action === 'sell' ? 'buy' : 'sell' },
      { confirmations: '1' },
      { inclusion: { ...r.inclusion, hash: zeroHash } },
      { inclusion: { ...r.inclusion, height: '1' } },
      { inclusion: { ...r.inclusion, time: r.inclusion.time + 1 } },
    ]
    for (const change of invalid)
      assert.equal(matchesRecordedReceipt(row, { ...r, ...change }), false, JSON.stringify(change))
    assert.equal(matchesRecordedReceipt({ ...row, status: 'pending' }, r), false)
    assert.equal(matchesRecordedReceipt({ ...row, receipt: undefined }, r), false)
    assert.equal(matchesRecordedReceipt({ ...row, hash: zeroHash }, r), false)
  }
})

test('completed history has no arbitrary hash input and no automatic receipt lookup', () => {
  const rows = [recorded(3), recorded(4)]
  const html = renderToStaticMarkup(
    createElement(WalletHistory, {
      en: true,
      slug: rows[0].plan.slug,
      rows,
      now: rows[0].plan.block.time,
      change: () => assert.fail(),
    }),
  )
  assert.match(html, /Buy · #3 YES × 8/)
  assert.match(html, /Sell · #3 YES × 3/)
  assert.match(html, /64 requests/)
  assert.match(html, /independently saved intent/)
  assert.doesNotMatch(html, /<input|0x[0-9a-fA-F]{64}/)
})
