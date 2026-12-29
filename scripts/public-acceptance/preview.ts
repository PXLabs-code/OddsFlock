import type { Fill } from '@/types/model'
import { sha256 } from './baseline'

export const wallet = '0xad5353afe30c2da57709e2704ef3ccdcf67eef24'
// SHA-256 of the selected core fields of the two complete cached rows and
// only the third ID and condition. Post-cutoff quotes are not part of the pin.
const anchor = 'b534f690598ef498e494babaeca4711fda8aeccf151fdb9cb744ca1ff1c557ae'
const markets = '14a77e8aa6592292fdb3df1226fd7d9d00060ee59dabb4838165b1e5759ce808'

export function checkPreview(bytes: Buffer, value: unknown, end: number, now: number) {
  const page = value as {
    rows: Fill[]
    at: number
    stale: boolean
    missing: boolean
    next: string | null
  }
  if (
    !page ||
    page.stale !== false ||
    typeof page.missing !== 'boolean' ||
    !Number.isSafeInteger(page.at) ||
    page.at > now + 60 ||
    page.at <= now - 3600 ||
    !Array.isArray(page.rows) ||
    page.rows.length > 500 ||
    (page.next !== null &&
      (!page.rows.length ||
        typeof page.next !== 'string' ||
        !/^[A-Za-z0-9_+\/=-]{1,4096}$/.test(page.next)))
  )
    return { status: 'REJECTED' }
  let previous = end
  for (const r of page.rows) {
    if (
      !r ||
      typeof r.token !== 'string' ||
      !/^[1-9]\d{0,77}$/.test(r.token) ||
      typeof r.hash !== 'string' ||
      !/^0x[0-9a-f]{64}$/.test(r.hash) ||
      typeof r.condition !== 'string' ||
      !/^0x[0-9a-f]{64}$/.test(r.condition) ||
      !['BUY', 'SELL'].includes(r.side) ||
      ![r.at, r.size, r.price, r.amount].every(Number.isSafeInteger) ||
      r.at > previous ||
      r.at <= end - 30 * 86400 ||
      r.price < 0 ||
      r.price > 1000000 ||
      r.size <= 0 ||
      (BigInt(r.price) * BigInt(r.size)) / 1000000n !== BigInt(r.amount) ||
      (r.reportedAmount === undefined
        ? r.estimatedAmount !== true
        : !Number.isSafeInteger(r.reportedAmount) ||
          r.reportedAmount < 0 ||
          r.estimatedAmount !== undefined) ||
      r.id !== [r.hash, r.token, r.side, r.at, r.size, r.price].join('/')
    )
      return { status: 'REJECTED' }
    previous = r.at
  }
  const top = page.rows.slice(0, 2).map((r) => [r.id, r.condition, r.amount, r.reportedAmount])
  const third = page.rows[2]
  const match = third && sha256(JSON.stringify([...top, [third.id, third.condition]])) === anchor
  const result = {
    at: page.at,
    count: page.rows.length,
    more: !!page.next,
    receivedSha256: sha256(bytes),
  }
  if (!match) return { ...result, status: 'DIFFERENT' }
  const labels = page.rows.slice(0, 2).map((r) => [r.outcome, r.eventSlug, r.marketSlug])
  // Only two labels were visible. The third can be cross-checked against
  // the adapter convention but never supplied as an original observation.
  const thirdLabelPresent = third.outcome !== undefined && third.outcome !== '—'
  if (sha256(JSON.stringify(labels)) !== markets || (thirdLabelPresent && third.outcome !== 'No'))
    return { ...result, status: 'LABEL_CONFLICT' }
  // This is not an execution identifier. Even a perfect match of the first
  // three IDs cannot distinguish repeated fills from duplicated observations.
  if (
    page.rows
      .slice(0, 3)
      .some(
        (r) =>
          r.ambiguous ||
          r.observation !== undefined ||
          page.rows.filter((other) => other.id === r.id).length !== 1,
      )
  )
    return { ...result, status: 'AMBIGUOUS' }
  return {
    ...result,
    status: 'MATCH',
    thirdLabelPresent,
    newThirdReportedMicro: third.reportedAmount ?? null,
  }
}
