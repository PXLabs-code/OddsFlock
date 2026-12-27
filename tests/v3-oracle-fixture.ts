// Public, historical one-minute USD candles. See docs/v3-oracle.md for re-fetch instructions.
// Independent venues in order: Coinbase Exchange, Bitstamp, Crypto.com Exchange.
// No private key, delegated signature, simulated price or on-chain authorization is stored.
import type { Observation } from '../src/v3/oracle'

export const oracleOpen: Observation[] = [
  {
    asset: 'BTC',
    closesAt: 1798331100,
    observedAt: 1798331160,
    pricesE8: ['4936903000000', '4937310000000', '4937864000000'],
    priceE8: '4937310000000',
  },
  {
    asset: 'ETH',
    closesAt: 1798331100,
    observedAt: 1798331160,
    pricesE8: ['158000000000', '158051000000', '158042000000'],
    priceE8: '158042000000',
  },
  {
    asset: 'SOL',
    closesAt: 1798331100,
    observedAt: 1798331160,
    pricesE8: ['6001000000', '6000000000', '6005000000'],
    priceE8: '6001000000',
  },
  {
    asset: 'XRP',
    closesAt: 1798331100,
    observedAt: 1798331160,
    pricesE8: ['80350000', '80363000', '80380000'],
    priceE8: '80363000',
  },
  {
    asset: 'LINK',
    closesAt: 1798331100,
    observedAt: 1798331160,
    pricesE8: ['781900000', '781700000', '782400000'],
    priceE8: '781900000',
  },
  {
    asset: 'ADA',
    closesAt: 1798331100,
    observedAt: 1798331160,
    pricesE8: ['12656000', '12670000', '12666000'],
    priceE8: '12666000',
  },
  {
    asset: 'DOGE',
    closesAt: 1798331100,
    observedAt: 1798331160,
    pricesE8: ['4883000', '4883100', '4883400'],
    priceE8: '4883100',
  },
  {
    asset: 'LTC',
    closesAt: 1798331100,
    observedAt: 1798331160,
    pricesE8: ['4221700000', '4220400000', '4222300000'],
    priceE8: '4221700000',
  },
]

export const oracleClose: Observation[] = [
  {
    asset: 'BTC',
    closesAt: 1798341900,
    observedAt: 1798341960,
    pricesE8: ['4919540000000', '4919665000000', '4920477000000'],
    priceE8: '4919665000000',
  },
  {
    asset: 'ETH',
    closesAt: 1798341900,
    observedAt: 1798341960,
    pricesE8: ['157593000000', '157596000000', '157611000000'],
    priceE8: '157596000000',
  },
  {
    asset: 'SOL',
    closesAt: 1798341900,
    observedAt: 1798341960,
    pricesE8: ['5968000000', '5967000000', '5967000000'],
    priceE8: '5967000000',
  },
  {
    asset: 'XRP',
    closesAt: 1798341900,
    observedAt: 1798341960,
    pricesE8: ['80060000', '80037000', '80060000'],
    priceE8: '80060000',
  },
  {
    asset: 'LINK',
    closesAt: 1798341900,
    observedAt: 1798341960,
    pricesE8: ['777600000', '777970000', '777400000'],
    priceE8: '777600000',
  },
  {
    asset: 'ADA',
    closesAt: 1798341900,
    observedAt: 1798341960,
    pricesE8: ['12622000', '12619000', '12619000'],
    priceE8: '12619000',
  },
  {
    asset: 'DOGE',
    closesAt: 1798341900,
    observedAt: 1798341960,
    pricesE8: ['4844000', '4843600', '4843600'],
    priceE8: '4843600',
  },
  {
    asset: 'LTC',
    closesAt: 1798341900,
    observedAt: 1798341960,
    pricesE8: ['4176900000', '4173700000', '4175200000'],
    priceE8: '4175200000',
  },
]

// Real public candles fetched 2026-12-27. The surrounding rows are intentionally
// retained to exercise exact timestamp selection when an upstream endpoint sorts differently.
export function btcCandles() {
  const coinbase = [
    [1798341960, 49195.41, 49221.1, 49195.41, 49214.32, 0.30623868],
    [1798341900, 49189.01, 49202.23, 49202.23, 49195.4, 1.51918853],
  ]
  const bitstamp = {
    data: {
      pair: 'BTC/USD',
      ohlc: [
        {
          timestamp: '1798341900',
          open: '49198.94',
          high: '49198.94',
          low: '49196.64',
          close: '49196.65',
          volume: '0.00053929',
        },
        {
          timestamp: '1798341960',
          open: '49202.17',
          high: '49220.02',
          low: '49202.17',
          close: '49210.11',
          volume: '0.01338462',
        },
      ],
    },
  }
  const crypto = {
    id: -1,
    method: 'public/get-candlestick',
    code: 0,
    result: {
      interval: '1m',
      instrument_name: 'BTC_USD',
      data: [
        { o: '49204.59', h: '49204.77', l: '49204.59', c: '49204.77', v: '0.36471', t: 1798341900000 },
      ],
    },
  }
  return { coinbase, bitstamp, crypto }
}
