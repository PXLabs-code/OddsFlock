import { getAddress, isHash, zeroAddress, type Address, type Hash } from 'viem'
import { catalogue } from '../../v3/catalogue'
import { release } from '../../v3/release'
import shipped from './published.json'

export type Pin = Readonly<{
  slug: string
  address: Address
  block: string
  transaction: Hash
  factory: Address
  batch: number
  period: 3600 | 86400 | 604800
  automatic: boolean
  termsHash: Hash
  catalogue: typeof catalogue
}>

// Statically generated only after verifying the receipt, factory, bytecode and full terms.
// A public registry response is discovery data and can never add a signing destination.
const addresses = new Set([release.address.toLowerCase()])
const names = new Set(['v3'])
export const pins: readonly Pin[] = Object.freeze(
  (shipped as unknown as Pin[]).map((input) => {
    const address = getAddress(input.address)
    if (
      address !== input.address ||
      address === zeroAddress ||
      addresses.has(address.toLowerCase()) ||
      !/^[a-z][a-z0-9-]{1,31}$/.test(input.slug) ||
      names.has(input.slug) ||
      !/^[1-9]\d{0,17}$/.test(input.block) ||
      !isHash(input.transaction) ||
      !isHash(input.termsHash) ||
      input.factory !== getAddress(input.factory) ||
      input.factory === zeroAddress ||
      !Number.isSafeInteger(input.batch) ||
      input.batch < 1 ||
      ![3600, 86400, 604800].includes(input.period) ||
      typeof input.automatic !== 'boolean' ||
      input.catalogue.length < 1 ||
      input.catalogue.length > 64
    )
      throw new Error('Invalid market batch pin')
    addresses.add(address.toLowerCase())
    names.add(input.slug)
    const seen = new Set<string>()
    const rows = input.catalogue.map(({ asset, closesAt, targetE8 }) => {
      const key = [asset, closesAt, targetE8].join(':')
      if (
        !['BTC', 'ETH'].includes(asset) ||
        !Number.isSafeInteger(closesAt) ||
        closesAt < 1 ||
        closesAt % 3600 ||
        !/^[1-9][0-9]{0,20}$/.test(targetE8) ||
        BigInt(targetE8) > 10n ** 20n ||
        seen.has(key)
      )
        throw new Error('Invalid pinned terms')
      seen.add(key)
      return Object.freeze({ asset, closesAt, targetE8 })
    })
    return Object.freeze({ ...input, catalogue: Object.freeze(rows) })
  }),
)

export function pinnedTerms(address: string) {
  if (address === release.address) return catalogue
  return pins.find((p) => p.address === address)?.catalogue
}
