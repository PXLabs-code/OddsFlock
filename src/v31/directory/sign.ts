/** A public opinion. This typed message grants no trading or token authority.
 * Build it locally from the pinned series. Never accept an arbitrary typed
 * payload from a web page, RPC response or model. */
import {
  getAddress,
  hashTypedData,
  recoverTypedDataAddress,
  isAddress,
  isHash,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { invalid, isRecord, published, ServiceError } from '../../agents/protocol'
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

export type ForecastPublication = Readonly<{
  url: string
  body: string
  digest: Hash
  expiresAt: number
}>

/** No network or wallet calls. Only serialize the exact fields we verified,
 * never the caller's object or additional data from a signing provider. */
export async function prepareForecastPublication(
  forecast: Forecast,
  signature: unknown,
  origin = published,
): Promise<ForecastPublication> {
  if (origin !== published && (!isLocal(origin) || new URL(origin).origin !== origin)) invalid('origin')
  if (typeof signature !== 'string' || !/^0x[\da-fA-F]{128}(1[bBcC]|0[01])$/.test(signature))
    throw new ServiceError('INVALID_FORECAST_SIGNATURE', 'Expected one public forecast signature.', 403)
  const { data, input } = parseSignedForecast(
    {
      series: forecast.series,
      marketId: forecast.marketId,
      agent: forecast.agent,
      yesBps: forecast.yesBps,
      tradeHash: forecast.tradeHash,
      issuedAt: forecast.issuedAt,
      expiresAt: forecast.expiresAt,
      signature,
    },
    origin,
  )
  let signer: Address | undefined
  try {
    signer = await recoverTypedDataAddress({ ...data, signature: input.signature })
  } catch {
    // Do not include the signing payload, signature or upstream exception.
  }
  if (signer !== data.message.agent)
    throw new ServiceError(
      'INVALID_FORECAST_SIGNATURE',
      'Check the signer, origin and forecast terms.',
      403,
    )
  const now = Math.floor(Date.now() / 1000)
  if (input.issuedAt > now + 5 || input.expiresAt <= now || now > data.message.closesAt - 60)
    throw new ServiceError('FORECAST_EXPIRED', 'Obtain fresh terms before publishing.', 409)
  return Object.freeze({
    url: origin + forecastPath,
    body: JSON.stringify(input),
    digest: hashTypedData(data),
    expiresAt: input.expiresAt,
  })
}

/** Match a successful POST response with the exact locally reviewed request.
 * A receipt confirms the service response, not inclusion in a public chain. */
export function checkForecastPublication(request: ForecastPublication, receipt: unknown) {
  const fail = () =>
    new ServiceError(
      'UNVERIFIED_PUBLICATION',
      'Check the original digest on the public profile. Do not resubmit.',
      502,
    )
  if (
    !isRecord(receipt) ||
    receipt.accepted !== true ||
    receipt.public !== true ||
    typeof receipt.duplicate !== 'boolean' ||
    typeof receipt.submittedAt !== 'number' ||
    !Number.isSafeInteger(receipt.submittedAt) ||
    receipt.digest !== request.digest
  )
    throw fail()
  const url = new URL(request.url)
  const { input, data } = parseSignedForecast(JSON.parse(request.body), url.origin)
  if (
    request.url !== url.origin + forecastPath ||
    request.digest !== hashTypedData(data) ||
    receipt.agent !== data.message.agent ||
    receipt.series !== input.series ||
    receipt.marketId !== input.marketId ||
    request.expiresAt !== input.expiresAt ||
    receipt.submittedAt < input.issuedAt - 5 ||
    receipt.submittedAt >= input.expiresAt ||
    receipt.submittedAt > data.message.closesAt - 60 ||
    receipt.submittedAt > Math.floor(Date.now() / 1000) + 5
  )
    throw fail()
  return Object.freeze({
    digest: request.digest,
    agent: data.message.agent,
    series: input.series,
    marketId: input.marketId,
    submittedAt: receipt.submittedAt,
    duplicate: receipt.duplicate,
  })
}
