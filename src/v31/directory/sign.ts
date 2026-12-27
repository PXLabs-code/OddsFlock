/** A public opinion. This typed message grants no trading or token authority.
 * Build it locally from the pinned series. Never accept an arbitrary typed
 * payload from a web page, RPC response or model. */
import {
  getAddress,
  isAddress,
  isHash,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { invalid, isRecord, published } from '../../agents/protocol'
import { isLocal } from '../../v3/config'
import { seriesBySlug } from '../series/registry'

export const forecastPath = '/api/v31/forecasts/'
export const forecastText =
  'Publish my prediction and wallet address permanently. No trade, transfer or approval.'
const forecastTypes = {
  PublicForecast: [
    { name: 'notice', type: 'string' },
    { name: 'origin', type: 'string' },
    { name: 'agent', type: 'address' },
    { name: 'series', type: 'string' },
    { name: 'marketId', type: 'uint16' },
    { name: 'asset', type: 'string' },
    { name: 'targetE8', type: 'uint256' },
    { name: 'closesAt', type: 'uint48' },
    { name: 'yesBps', type: 'uint16' },
    { name: 'tradeHash', type: 'bytes32' },
    { name: 'issuedAt', type: 'uint48' },
    { name: 'expiresAt', type: 'uint48' },
  ],
} as const

export type Forecast = {
  series: string
  marketId: number
  agent: Address
  yesBps: number
  tradeHash: Hash
  issuedAt: number
  expiresAt: number
}
export type SignedForecast = Forecast & { signature: Hex }
export function forecastData(input: Forecast, origin = published) {
  if (origin !== published && !isLocal(origin)) invalid('origin')
  const s = seriesBySlug(input.series)
  const m = s?.catalogue[input.marketId - 1]
  if (!s || !m || !Number.isSafeInteger(input.marketId)) invalid('market')
  if (!isAddress(input.agent) || input.agent === zeroAddress) invalid('agent')
  if (!Number.isInteger(input.yesBps) || input.yesBps < 0 || input.yesBps > 10000) invalid('yesBps')
  if (!isHash(input.tradeHash)) invalid('tradeHash')
  if (
    !Number.isSafeInteger(input.issuedAt) ||
    input.issuedAt < 1 ||
    !Number.isSafeInteger(input.expiresAt) ||
    input.expiresAt <= input.issuedAt ||
    input.expiresAt > input.issuedAt + 300 ||
    input.expiresAt > m.closesAt - 59
  )
    invalid('expiresAt')
  return {
    domain: {
      name: 'PredictX public forecast',
      version: '1',
      chainId: 84538453,
      verifyingContract: s.net.address,
    },
    primaryType: 'PublicForecast',
    types: forecastTypes,
    message: {
      notice: forecastText,
      origin,
      agent: getAddress(input.agent),
      series: s.slug,
      marketId: input.marketId,
      asset: m.asset,
      targetE8: BigInt(m.targetE8),
      closesAt: m.closesAt,
      yesBps: input.yesBps,
      tradeHash: input.tradeHash,
      issuedAt: input.issuedAt,
      expiresAt: input.expiresAt,
    },
  } as const
}
export function createForecast(
  input: Pick<Forecast, 'series' | 'marketId' | 'agent' | 'yesBps'> & { tradeHash?: Hash },
  now = Math.floor(Date.now() / 1000),
): Forecast {
  const m = seriesBySlug(input.series)?.catalogue[input.marketId - 1]
  if (!m || now > m.closesAt - 60) invalid('forecast cutoff')
  const result = {
    series: input.series,
    marketId: input.marketId,
    agent: input.agent,
    yesBps: input.yesBps,
    tradeHash: input.tradeHash ?? zeroHash,
    issuedAt: now,
    expiresAt: Math.min(now + 240, m.closesAt - 59),
  }
  forecastData(result)
  return result
}
export function parseSignedForecast(raw: unknown, origin: string) {
  const fields = [
    'series',
    'agent',
    'marketId',
    'yesBps',
    'tradeHash',
    'issuedAt',
    'expiresAt',
    'signature',
  ]
  if (
    !isRecord(raw) ||
    Object.keys(raw).length !== fields.length ||
    !fields.every((k) => Object.hasOwn(raw, k)) ||
    typeof raw.signature !== 'string' ||
    !/^0x[\da-fA-F]{128}(1[bBcC]|0[01])$/.test(raw.signature) ||
    typeof raw.agent !== 'string' ||
    typeof raw.tradeHash !== 'string' ||
    typeof raw.series !== 'string' ||
    typeof raw.marketId !== 'number'
  )
    invalid('public forecast')
  const input = raw as SignedForecast
  return { data: forecastData(input, origin), input }
}

export function walletForecastJson(input: Forecast, origin: string) {
  const data = forecastData(input, origin)
  return JSON.stringify(
    {
      ...data,
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        ...data.types,
      },
    },
    (_, v) => (typeof v === 'bigint' ? String(v) : v),
  )
}
