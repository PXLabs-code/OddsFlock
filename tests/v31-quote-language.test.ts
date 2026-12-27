import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseQuote, quoteFragment } from '../src/components/agents/quote-language'

test('a language change carries only the current simulated quote in a fragment', () => {
  for (const series of ['v3', 'weekly', 'eth-v2', 'btc-hour-a']) {
    for (const side of ['YES', 'NO'] as const) {
      for (const buy of [true, false]) {
        for (const qty of ['1', '500', '9999', '10000']) {
          const hash = quoteFragment({ series, market: 3, side, buy, qty })
          const url = new URL('https://example.invalid/en/?market=3')
          url.hash = hash
          assert.equal(url.search, '?market=3')
          assert.deepEqual(parseQuote(url.hash, series), {
            market: 3,
            no: side === 'NO',
            sell: !buy,
            qty,
          })
          assert.equal(parseQuote(url.hash, 'daily'), undefined)
        }
      }
    }
  }
})

test('invalid or private input is never copied to the language link', () => {
  const preview = { series: 'v3', market: 3, side: 'YES' as const, buy: true }
  for (const qty of ['', '0', '01', '-1', '1e3', '1.5', '10001', '0x' + '1'.repeat(40), '1&next=2']) {
    assert.equal(quoteFragment({ ...preview, qty }), '')
  }
  for (const market of [0, -1, 1.2, NaN, 2147483648]) {
    assert.equal(quoteFragment({ ...preview, market, qty: '10' }), '')
  }
})

test('only complete recognized preview fragments have an effect', () => {
  for (const hash of [
    '#connect-agent',
    '#quote=v3.02.NO.buy.1',
    '#quote=v3.2.BOTH.buy.1',
    '#quote=v3.2.NO.claim.1',
    '#quote=v3.2.NO.buy.1.1',
    '#quote=v3.2.NO.buy.1?x=0',
    '#quote=v3.2.NO.buy.1#quote=v3.3.YES.sell.5',
  ])
    assert.equal(parseQuote(hash, 'v3'), undefined)
})
