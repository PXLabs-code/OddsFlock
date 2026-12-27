// Never attach a cause, provider payload, API body, account or SIWE text to a
// login failure. Only these closed sets can flow into the local diagnostic UI.
export type LoginStage =
  | 'wallet_discovery'
  | 'account_request'
  | 'chain_check'
  | 'account_review'
  | 'pre_challenge_recheck'
  | 'challenge_request'
  | 'challenge_received'
  | 'siwe_validation'
  | 'signer_recheck'
  | 'signature_gesture'
  | 'signature_requested'
  | 'signature_received'
  | 'post_sign_recheck'
  | 'signature_verified'
  | 'session_confirmed'
  | 'application_ready'

// Preserve the existing internal error keys for transaction and session callers.
const messages = {
  SECURITY_RISK: 'malicious',
  READ_ONLY: 'readOnly',
  ORIGIN_INVALID: 'origin',
  USER_REJECTED: 'cancelled',
  USER_GESTURE_REQUIRED: 'gestureRequired',
  LOGIN_CANCELLED: 'loginCancelled',
  LOGIN_BUSY: 'loginBusy',
  REQUEST_PENDING: 'pending',
  WALLET_TIMEOUT: 'walletTimeout',
  PROVIDER_INTERNAL: 'providerInternal',
  PROVIDER_DISCONNECTED: 'providerDisconnected',
  PROVIDER_UNAUTHORIZED: 'unauthorized',
  PROVIDER_UNSUPPORTED: 'unsupported',
  PROVIDER_PARAMS: 'invalidParams',
  PROVIDER_ERROR: 'providerError',
  ACCOUNT_CHANGED: 'account',
  CHAIN_CHANGED: 'chain',
  CHAIN_UNKNOWN: 'unknownChain',
  CHAIN_READ_FAILED: 'chainRead',
  ACCOUNT_READ_FAILED: 'accountRead',
  API_NETWORK: 'network',
  API_TIMEOUT: 'apiTimeout',
  API_UNAVAILABLE: 'unavailable',
  API_INVALID: 'invalid',
  BOOKMARK_LIMIT: 'limit',
  RATE_LIMITED: 'rate',
  SIWE_INVALID: 'invalidSiwe',
  SIGNATURE_INVALID: 'signature',
  COOKIE_MISSING: 'cookie',
  SESSION_CHANGED: 'changedSession',
  EXPIRED: 'expired',
  UNKNOWN: 'unknown',
} as const

export type LoginCode = keyof typeof messages
export type LoginDiagnostic = {
  stage: LoginStage
  result: 'start' | 'ok' | 'error'
  code?: LoginCode
}

export class LoginFailure extends Error {
  constructor(
    readonly code: LoginCode,
    readonly stage?: LoginStage,
  ) {
    super(messages[code])
  }
}

const keys = new Map<string, LoginCode>(
  (Object.keys(messages) as LoginCode[]).map((code) => [messages[code], code]),
)

const risk =
  /(?:\bphishing\b|\bmalicious\b|\bunsafe (?:domain|site|origin|request|url)\b|\bdeceptive site\b|\bsecurity (?:warning|alert|risk)\b|恶意|危险网站|风险网站|钓鱼|危険フラグ|悪質|フィッシング|危険なサイト)/i

// EIP-1193 errors may be wrapped in JSON-RPC errors, with getters or cycles.
// Bound work and inspect only known error fields. Never stringify the object.
export function providerCode(error: unknown, fallback: LoginCode): LoginCode {
  const queue = new Set<unknown>([error])
  const codes = new Set<number>()
  let rejected = false
  for (const value of queue) {
    if (typeof value === 'string') {
      const text = value.slice(0, 1024)
      if (risk.test(text)) return 'SECURITY_RISK'
      if (/user rejected|user denied/i.test(text)) rejected = true
    } else if (value && typeof value === 'object') {
      for (const key of ['message', 'code', 'cause', 'data', 'originalError', 'error']) {
        try {
          const field = (value as Record<string, unknown>)[key]
          if (key === 'code') {
            if (typeof field === 'number') codes.add(field)
          } else if (field != null && queue.size < 32) queue.add(field)
        } catch {
          // One broken field must not mask a warning in a sibling.
        }
      }
    }
  }
  // Only 4902 permits proposing a network. Never let it override a warning,
  // cancellation, pending request, or loss of access from another layer.
  if (rejected || codes.has(4001)) return 'USER_REJECTED'
  if (codes.has(-32002)) return 'REQUEST_PENDING'
  if (codes.has(4100)) return 'PROVIDER_UNAUTHORIZED'
  if (codes.has(4200) || codes.has(-32601)) return 'PROVIDER_UNSUPPORTED'
  if (codes.has(4900) || codes.has(4901)) return 'PROVIDER_DISCONNECTED'
  if (codes.has(-32602)) return 'PROVIDER_PARAMS'
  if (codes.has(4902)) return 'CHAIN_UNKNOWN'
  if (codes.has(-32603)) return 'PROVIDER_INTERNAL'
  return fallback
}

export function loginCode(error: unknown): LoginCode {
  let fallback: LoginCode = 'UNKNOWN'
  try {
    if (error instanceof LoginFailure && Object.hasOwn(messages, error.code)) return error.code
    if (error instanceof Error) fallback = keys.get(error.message) ?? fallback
  } catch {
    // A revoked proxy can throw even during instanceof.
  }
  return providerCode(error, fallback)
}

export function riskWarning(error: unknown) {
  return loginCode(error) === 'SECURITY_RISK'
}
