import Ajv from 'ajv'

// This is a completeness check, never a permission to connect, sign or deploy.
// Only fixed reason codes leave the validator. Never print the supplied record.
const exact = (properties: Record<string, object>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})
const ref = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9._-]{1,31}$' }
const version = { type: 'string', pattern: '^[0-9]+([.][0-9]+){0,4}$', maxLength: 32 }
const locale = { type: 'string', pattern: '^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$' }
const yes = { const: true }
const zero = { const: 0 }
const suite = exact({
  evidence: ref,
  passed: { type: 'integer', minimum: 1 },
  failed: zero,
  skipped: zero,
})
const device = exact({
  evidence: ref,
  osVersion: version,
  browserVersion: version,
  walletVersion: version,
  walletLocale: locale,
  pageLocale: locale,
  officialInstall: yes,
  protectionEnabled: yes,
  isolatedEmptyWallet: yes,
  cleanHome: yes,
  cleanForecast: yes,
  refreshAndResume: yes,
  logoutAndReopen: yes,
  correctSiwe: yes,
  warnings: zero,
  unexpectedRequests: zero,
  approvals: zero,
  transactions: zero,
})
const valid = new Ajv().compile(
  exact({
    origin: { type: 'string' },
    workerSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    checkedAt: { type: 'string', format: 'date-time', pattern: 'Z$' },
    incidentClearance: ref,
    release: ref,
    tester: ref,
    reviewer: ref,
    privacyChecked: yes,
    checks: exact({
      identity: suite,
      desktop: suite,
      mobile: suite,
      iPhone: suite,
      iPad: suite,
      firefox: suite,
      workerGuard: suite,
      workerBrowser: suite,
      worker: suite,
      d1: suite,
      publicApi: suite,
      publicBrowser: suite,
    }),
    devices: exact({ chromeExtension: device, iosMobile: device, androidMobile: device }),
  }),
)

export function walletAcceptance(
  record: unknown,
  target: { origin: string; workerSha256: string | null; readOnly: boolean },
) {
  const blockers: string[] = []
  if (target.readOnly) blockers.push('AUTH-01_READ_ONLY')
  if (!target.workerSha256) blockers.push('BUILD_MISSING_OR_MISMATCHED')
  if (!valid(record)) {
    blockers.push('EVIDENCE_MISSING_INCOMPLETE_OR_FAILED')
    return blockers
  }
  const data = record as {
    origin: string
    workerSha256: string
    checkedAt: string
    tester: string
    reviewer: string
    checks: Record<string, { evidence: string }>
    devices: Record<string, { evidence: string }>
  }
  if (data.origin !== target.origin || data.workerSha256 !== target.workerSha256)
    blockers.push('EVIDENCE_FOR_OTHER_BUILD')
  if (data.tester.toLowerCase() === data.reviewer.toLowerCase())
    blockers.push('INDEPENDENT_REVIEW_REQUIRED')
  const ids = Object.values(data.devices).map((entry) => entry.evidence.toLowerCase())
  const automated = new Set(Object.values(data.checks).map((entry) => entry.evidence.toLowerCase()))
  if (new Set(ids).size !== ids.length || ids.some((id) => automated.has(id)))
    blockers.push('SEPARATE_DEVICE_EVIDENCE_REQUIRED')
  const time = Date.parse(data.checkedAt)
  if (
    !Number.isFinite(time) ||
    time > Date.now() ||
    new Date(time).toISOString().slice(0, 19) !== data.checkedAt.slice(0, 19)
  )
    blockers.push('INVALID_CHECK_TIME')
  return blockers
}
