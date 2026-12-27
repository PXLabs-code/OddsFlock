import type { LoginDiagnostic, LoginStage } from '@/web3/client'
import { useWalletUI } from './wallet-ui'

const labels = {
  wallet_discovery: ['发现钱包', 'Wallet discovery'],
  account_request: ['连接账户', 'Account connection'],
  chain_check: ['核对网络和账户', 'Network and account check'],
  account_review: ['确认登录用途', 'Sign-in review'],
  pre_challenge_recheck: ['核对当前账户', 'Account recheck'],
  challenge_request: ['申请一次性登录消息', 'Sign-in challenge'],
  challenge_received: ['接收登录消息', 'Challenge delivery'],
  siwe_validation: ['检查登录消息', 'SIWE validation'],
  signer_recheck: ['签名前核对账户和网络', 'Pre-signing check'],
  signature_gesture: ['确认继续签名', 'Resume signature request'],
  signature_requested: ['请求钱包签名', 'Wallet signature request'],
  signature_received: ['检查钱包签名', 'Signature response'],
  post_sign_recheck: ['签名后核对账户和网络', 'Post-signing check'],
  signature_verified: ['服务端验签', 'Server verification'],
  session_confirmed: ['确认登录会话', 'Session check'],
  application_ready: ['核对登录状态', 'Application readiness'],
} satisfies Record<LoginStage, [string, string]>

export function stageName(stage: LoginStage, t: (zh: string, en: string) => string) {
  return t(...labels[stage])
}

// Called only when the user chooses a provider. This label is local to the
// open page and has no relationship to a SIWE nonce or a server credential.
export function startDiagnosticAttempt() {
  const start = performance.now()
  try {
    return {
      start,
      label: 'PX-' + crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, '0'),
    }
  } catch {
    return { start, label: '' }
  }
}

export function diagnosticStep(event: LoginDiagnostic, start: number) {
  const ms = performance.now() - start
  const elapsed =
    ms < 1000 ? 'lt1s' : ms < 5000 ? '1-5s' : ms < 15000 ? '5-15s' : ms < 60000 ? '15-60s' : '60s+'
  return { ...event, elapsed }
}

// Build a summary from closed fields only. Do not serialize an Error, provider
// object, DOM text, URL, wall time, account identifier, credential or cookie.
export function WalletDiagnostics({
  steps,
  attempt,
  reportedRisk,
  onCopy,
}: {
  steps: ReturnType<typeof diagnosticStep>[]
  attempt: string
  reportedRisk: boolean
  onCopy: (value: string) => void
}) {
  const { t } = useWalletUI()
  if (!steps.length) return null
  const report = [
    attempt,
    ...(reportedRisk ? ['USER_REPORTED_RISK'] : []),
    ...steps.map(({ stage, result, code, elapsed }) =>
      [stage, result, code, elapsed].filter(Boolean).join(' '),
    ),
  ].join('\n')
  return (
    <details className="wallet-diagnostics">
      <summary>{t('本次登录诊断', 'Sign-in diagnostics')}</summary>
      <p>
        {t(
          '仅保留本页最近一次尝试。耗时从选择钱包开始计算。请求发出不代表钱包已弹窗。',
          'Only the latest attempt is kept here. Time starts at wallet selection. A request does not confirm a visible prompt.',
        )}
      </p>
      {attempt && (
        <button type="button" className="wallet-action" onClick={() => onCopy(report)}>
          {t('复制脱敏诊断', 'Copy sanitized diagnostics')}
          <code>{attempt}</code>
        </button>
      )}
      <ol>
        {steps.map(({ stage, result, code, elapsed }) => (
          <li key={stage} data-result={result}>
            <span>
              {stageName(stage, t)}
              <code>{stage}</code>
            </span>
            <span>
              {code ? <code>{code}</code> : result === 'ok' ? t('通过', 'OK') : t('等待中', 'Pending')}
              <small>{elapsed === 'lt1s' ? '<1s' : elapsed}</small>
            </span>
          </li>
        ))}
      </ol>
    </details>
  )
}
