'use client'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isHash, type Address, type Hash } from 'viem'
import { AlertCircle, CheckCircle2, LoaderCircle, ShieldCheck } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { useWallet } from '../wallet'
import { short, watchWallet } from '@/web3/client'
import { ServiceError } from '@/agents/protocol'
import {
  delegateEntries,
  delegateUnresolved,
  dismissDelegate,
  reconcileDelegate,
  requestDelegate,
  type DelegateEntry,
} from '@/v31/wallet-checkout'
import {
  createDelegateClient,
  type DelegateIntent,
  type DelegatePlan,
  type DelegatePolicy,
  type DelegateReceipt,
} from '../../../packages/agent-client/delegate'
import { CopyValue, language } from '../agents/common'
import { problem, gas, px, odds, usd, utc } from '../v3/format'

export type Execute = (intent: DelegateIntent) => void
const actions: Record<DelegateIntent['action'], [string, string]> = {
  deploy: ['部署授权钱包', 'Deploy agent wallet'],
  faucet: ['领取测试币', 'Claim test tokens'],
  configure: ['设置交易权限', 'Set trading policy'],
  rotate: ['更换代理地址', 'Rotate agent'],
  revoke: ['撤销代理', 'Revoke agent'],
  withdraw: ['转回所有者', 'Return to owner'],
  buy: ['买入', 'Buy'],
  sell: ['卖出', 'Sell'],
  claim: ['领取结算款', 'Claim payout'],
}
export function delegateMessage(error: unknown, en: boolean) {
  const t = language(en)
  const code = error instanceof ServiceError ? error.code : error instanceof Error ? error.message : ''
  switch (code) {
    case 'INVALID_AGENT':
    case 'INVALID_ADDRESS':
    case 'EOA_REQUIRED':
      return t(
        '请使用不同于所有者和合约的独立代理地址。',
        'Use a separate agent EOA, distinct from owner and contracts.',
      )
    case 'NO_POLICY':
    case 'EXPIRED':
    case 'NOT_AUTHORIZED':
    case 'OUT_OF_SCOPE':
      return t(
        '当前账户、市场或方向未获有效授权。',
        'No active permission for this account, market or side.',
      )
    case 'RISK_LIMIT':
    case 'TRADE_LIMIT':
    case 'BUDGET_LIMIT':
    case 'DAILY_LIMIT':
      return t(
        '超过风险或交易限额。请核对已用额度。',
        'Risk or spending limit exceeded. Review used allowances.',
      )
    case 'SLIPPAGE_LIMIT':
    case 'PRICE_LIMIT':
      return t('报价超出授权价格或滑点范围。', 'The quote exceeds the price or slippage limits.')
    case 'WALLET_CHANGED':
    case 'ALREADY_SUBMITTED':
    case 'ALREADY_DEPLOYED':
      return t(
        '钱包状态发生变化或操作已提交。核对本机记录后再继续。',
        'Wallet changed or action already submitted. Inspect local activity.',
      )
    case 'NOT_CLAIMABLE':
      return t('仓位尚不可领取，或已领取。', 'This position is not claimable.')
    case 'PENDING':
    case 'RECEIPT_PENDING':
      return t(
        '结果尚未核实。请对照钱包与下方操作记录，切勿重复提交。',
        'Outcome unknown. Check wallet and local activity before another submission.',
      )
    default:
      return problem(error, en)
  }
}

export function PolicyLines({ p, en }: { p: DelegatePolicy; en: boolean }) {
  const t = language(en)
  return (
    <>
      <div>
        <dt>{t('代理账户', 'Agent')}</dt>
        <dd>{p.agent}</dd>
      </div>
      <div>
        <dt>{t('授权截止', 'Expires')}</dt>
        <dd>{utc(p.expiresAt, true)} UTC</dd>
      </div>
      <div>
        <dt>YES · ID</dt>
        <dd>{p.yesIds.join(', ') || '—'}</dd>
      </div>
      <div>
        <dt>NO · ID</dt>
        <dd>{p.noIds.join(', ') || '—'}</dd>
      </div>
      <div>
        <dt>{t('累计买入上限', 'Total buy cap')}</dt>
        <dd>{px(p.budgetMicro)} pxUSDC</dd>
      </div>
      <div>
        <dt>{t('每日买入上限', 'Daily buy cap')}</dt>
        <dd>{px(p.dailyMicro)} pxUSDC</dd>
      </div>
      <div>
        <dt>{t('单笔上限', 'Per trade')}</dt>
        <dd>{px(p.perTradeMicro)} pxUSDC</dd>
      </div>
      <div>
        <dt>{t('风险上限', 'Risk ceiling')}</dt>
        <dd>{px(p.maxRiskMicro)} pxUSDC</dd>
      </div>
      <div>
        <dt>{t('买入最高价', 'Maximum buy price')}</dt>
        <dd>{odds(p.maxBuyBps)}</dd>
      </div>
      <div>
        <dt>{t('卖出最低价', 'Minimum sell price')}</dt>
        <dd>{odds(p.minSellBps)}</dd>
      </div>
      <div>
        <dt>{t('最大滑点', 'Max slippage')}</dt>
        <dd>{odds(p.maxSlippageBps)}</dd>
      </div>
    </>
  )
}
type Review = {
  intent: DelegateIntent
  plan?: DelegatePlan
  phase: 'prepare' | 'review' | 'preflight' | 'wallet' | 'waiting' | 'done' | 'error'
  error?: string
  hash?: Hash
  receipt?: DelegateReceipt
}
export function useDelegateAction(
  en: boolean,
  slug: string,
  now: number,
  change: (wallet?: Address) => void,
  target?: Address,
) {
  const { session, wallet } = useWallet()
  const t = language(en)
  const [state, set] = useState<Review>()
  const [consent, accept] = useState(false)
  const seq = useRef(0),
    running = useRef(false)
  const reviewing =
    state?.phase === 'prepare' || state?.phase === 'review' || state?.phase === 'preflight'
  const bound = (intent: DelegateIntent) =>
    (intent.action === 'deploy' ? undefined : intent.wallet) === target
  useLayoutEffect(() => {
    // Navigation before the wallet prompt cancels the review. A deployment
    // receipt changes the URL after submission and must stay visible.
    if (!reviewing) return
    const cancel = () => {
      seq.current++
      running.current = false
      set(undefined)
      accept(false)
    }
    window.addEventListener('popstate', cancel)
    window.addEventListener('px:hub', cancel)
    return () => {
      window.removeEventListener('popstate', cancel)
      window.removeEventListener('px:hub', cancel)
    }
  }, [reviewing])
  useLayoutEffect(() => {
    const invalidate = () => {
      seq.current++
      running.current = false
    }
    const cancel = () => {
      invalidate()
      set(undefined)
      accept(false)
    }
    const off = wallet ? watchWallet(wallet.provider, cancel, cancel) : undefined
    return () => {
      invalidate()
      off?.()
    }
  }, [wallet, session, slug])
  const start: Execute = async (intent) => {
    if (
      state ||
      running.current ||
      !session ||
      !wallet ||
      session.chainId !== 84538453 ||
      intent.from !== session.address ||
      !bound(intent)
    )
      return
    running.current = true
    const id = ++seq.current
    set({ phase: 'prepare', intent })
    accept(false)
    try {
      if (delegateEntries(slug, intent.from).some(delegateUnresolved)) throw Error('PENDING')
      const plan = await createDelegateClient(slug).prepare(intent)
      if (seq.current === id) set({ phase: 'review', intent, plan })
    } catch (e) {
      if (seq.current === id) set({ phase: 'error', intent, error: delegateMessage(e, en) })
    } finally {
      if (seq.current === id) running.current = false
    }
  }
  const send = async () => {
    if (!session || !wallet || state?.phase !== 'review' || !state.plan || running.current || !consent)
      return
    const { plan, intent } = state
    if (session.address !== intent.from || now >= plan.expiresAt || !bound(intent)) return
    const n = ++seq.current
    const valid = () => n === seq.current
    let hash: Hash | undefined
    running.current = true
    set({ intent, phase: 'preflight' })
    try {
      const { record, saved } = await requestDelegate(
        slug,
        wallet.provider,
        session,
        intent,
        plan,
        valid,
        () => {
          if (valid()) set({ phase: 'wallet', intent })
        },
      )
      if (!valid()) return
      hash = record.hash
      if (!saved || !hash) throw Error('PENDING')
      set({ phase: 'waiting', intent, hash })
      for (let i = 0; i < 9; i++) {
        await new Promise((r) => setTimeout(r, i ? 2200 : 1000))
        if (!valid()) return
        try {
          const receipt = await reconcileDelegate(slug, record, hash)
          if (valid()) {
            set({ intent, phase: 'done', receipt, hash })
            change(intent.action === 'deploy' ? receipt.wallet : undefined)
          }
          return
        } catch (e) {
          if (!(e instanceof ServiceError) || e.code !== 'RECEIPT_PENDING') throw e
        }
      }
      throw Error('PENDING')
    } catch (e) {
      if (valid()) set({ phase: 'error', error: delegateMessage(e, en), hash, intent })
    } finally {
      if (valid()) running.current = false
    }
  }
  const close = () => {
    seq.current++
    running.current = false
    set(undefined)
    accept(false)
  }
  if (!state) return { start, dialog: null }
  const { intent, phase, plan, receipt, hash } = state
  const seconds = plan ? Math.max(0, Math.ceil(plan.expiresAt - now)) : 0
  const labels = {
    prepare: t('模拟执行', 'Simulating action'),
    review: t('复核交易', 'Review action'),
    preflight: t('复核链上状态', 'Checking on-chain state'),
    wallet: t('等待钱包确认', 'Check your wallet'),
    waiting: t('核验链上回执', 'Verifying receipt'),
    done:
      receipt?.status === 'failed'
        ? t('链上执行失败', 'Transaction reverted')
        : t('链上确认完成', 'Transaction confirmed'),
    error: t('未完成操作', 'Action incomplete'),
  }
  return {
    start,
    dialog: (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close()
        }}
      >
        <DialogContent className="vx-dialog hx-modal" aria-describedby="delegate-risk">
          <DialogTitle className="vx-dialog-title">
            {phase === 'error' || receipt?.status === 'failed' ? (
              <AlertCircle size={20} />
            ) : phase === 'done' ? (
              <CheckCircle2 size={20} />
            ) : phase === 'review' ? (
              <ShieldCheck size={20} />
            ) : (
              <LoaderCircle className="ax-spin" size={20} />
            )}
            {labels[phase]}
          </DialogTitle>
          <DialogDescription id="delegate-risk">
            Base Vibenet · 84538453 · {t('无现金价值的测试资产', 'Test tokens with no monetary value')}
          </DialogDescription>
          {phase === 'review' && plan && (
            <>
              <dl className="hx-facts">
                <div>
                  <dt>{t('操作', 'Action')}</dt>
                  <dd>{actions[intent.action][Number(en)]}</dd>
                </div>
                <div>
                  <dt>{t('签名账户', 'Signer')}</dt>
                  <dd>{intent.from}</dd>
                </div>
                <div>
                  <dt>{t('系列', 'Series')}</dt>
                  <dd>
                    {slug} · {plan.markets}
                  </dd>
                </div>
                {'wallet' in intent && (
                  <div>
                    <dt>{t('授权钱包', 'Agent wallet')}</dt>
                    <dd>{intent.wallet}</dd>
                  </div>
                )}
                {'expectedNonce' in intent && (
                  <div>
                    <dt>{t('钱包序号', 'Wallet nonce')}</dt>
                    <dd>{intent.expectedNonce}</dd>
                  </div>
                )}
                {intent.action === 'configure' && <PolicyLines p={intent.policy} en={en} />}
                {intent.action === 'rotate' && (
                  <div>
                    <dt>{t('新代理', 'New agent')}</dt>
                    <dd>{intent.agent}</dd>
                  </div>
                )}
                {plan.market && (
                  <>
                    <div>
                      <dt>{t('市场', 'Market')}</dt>
                      <dd>
                        #{plan.market.marketId} · {plan.market.asset} ≥ {usd(plan.market.targetE8)}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('交易截止', 'Trading closes')}</dt>
                      <dd>{utc(plan.market.closesAt, true)} UTC</dd>
                    </div>
                  </>
                )}
                {'side' in intent && (
                  <>
                    <div>
                      <dt>{t('份额', 'Shares')}</dt>
                      <dd>
                        {intent.side} × {intent.shares}
                      </dd>
                    </div>
                    <div>
                      <dt>
                        {intent.action === 'buy'
                          ? t('最高成本', 'Maximum cost')
                          : t('最低回款', 'Minimum proceeds')}
                      </dt>
                      <dd>{px(intent.limitMicro)} pxUSDC</dd>
                    </div>
                  </>
                )}
                {plan.amountMicro !== undefined && (
                  <div>
                    <dt>{t('模拟金额', 'Simulated amount')}</dt>
                    <dd>{px(plan.amountMicro)} pxUSDC</dd>
                  </div>
                )}
                <div>
                  <dt>{t('原生币金额', 'Native value')}</dt>
                  <dd>0 ETH</dd>
                </div>
                <div>
                  <dt>{t('网络费估计', 'Estimated gas')}</dt>
                  <dd>{gas(plan.feeWei)} ETH</dd>
                </div>
                <div>
                  <dt>{t('数据摘要', 'Input hash')}</dt>
                  <dd>{plan.inputHash}</dd>
                </div>
              </dl>
              <p>
                {intent.action === 'configure'
                  ? t(
                      '此代理在权限范围内可独立下单。重新授权不会重置已用预算及亏损。',
                      'The agent can trade independently within these limits. Reauthorization preserves spending and losses.',
                    )
                  : t(
                      '仅在钱包展示相同的账户、目标与数据时继续。',
                      'Continue only if the wallet shows the same account, destination and data.',
                    )}
              </p>
              <label className="hx-consent">
                <input type="checkbox" checked={consent} onChange={(e) => accept(e.target.checked)} />
                {t('我已核对上述操作和测试网费用。', 'I reviewed this action and the testnet fee.')}
              </label>
              <button
                className="vx-primary"
                disabled={!seconds || !consent || !bound(intent)}
                onClick={send}
              >
                {seconds && bound(intent)
                  ? t('在钱包中确认', 'Confirm in wallet') + ' · ' + seconds + ' s'
                  : t('复核失效，请关闭后重新核对', 'Review expired. Close and review again.')}
              </button>
            </>
          )}
          {state.error && <p role="alert">{state.error}</p>}
          {hash && (
            <CopyValue en={en} text={hash} title={t('复制交易哈希', 'Copy transaction hash')}>
              {short(hash)}
            </CopyValue>
          )}
          {receipt?.wallet && (
            <p>
              {t('授权钱包', 'Agent wallet')} · {receipt.wallet}
            </p>
          )}
          {(phase === 'done' || phase === 'error') && (
            <button className="vx-primary" onClick={close}>
              {t('关闭', 'Done')}
            </button>
          )}
          {(phase === 'wallet' || phase === 'waiting') && (
            <p>
              {t(
                '请勿重复发送。关闭窗口后可在本机操作记录中核验。',
                'Do not resubmit. Check local activity if you close this dialog.',
              )}
            </p>
          )}
        </DialogContent>
      </Dialog>
    ),
  }
}

export function useLocalHistory(slug: string, address?: Address) {
  const [data, set] = useState<{ id: string; rows: DelegateEntry[]; failed: boolean }>()
  const id = slug + address
  useEffect(() => {
    if (!address) return
    const sync = () => {
      try {
        set({ id, rows: delegateEntries(slug, address), failed: false })
      } catch {
        set({ id, rows: [], failed: true })
      }
    }
    const timer = setTimeout(sync, 0)
    window.addEventListener('storage', sync)
    window.addEventListener('px:v31:delegate:activity', sync)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('storage', sync)
      window.removeEventListener('px:v31:delegate:activity', sync)
    }
  }, [slug, address, id])
  return data?.id === id ? data : undefined
}

export function WalletHistory({
  rows,
  en,
  slug,
  now,
  change,
}: {
  rows: DelegateEntry[]
  en: boolean
  slug: string
  now: number
  change: (wallet?: Address) => void
}) {
  const [hash, edit] = useState(''),
    [busy, load] = useState(false),
    [issue, warn] = useState(''),
    [accept, agree] = useState(false)
  const pending = rows.find(delegateUnresolved)
  const t = language(en)
  const attempt = async (remove = false) => {
    if (!pending || busy) return
    load(true)
    warn('')
    try {
      if (remove && accept) await dismissDelegate(slug, pending)
      else {
        const value = hash.trim() || pending.hash
        if (!value || !isHash(value)) throw Error('RECEIPT_MISMATCH')
        const result = await reconcileDelegate(slug, pending, value)
        change(result.action === 'deploy' ? result.wallet : undefined)
      }
      edit('')
      agree(false)
    } catch (e) {
      warn(delegateMessage(e, en))
    } finally {
      load(false)
    }
  }
  const labels = {
    unknown: t('未知', 'Unknown'),
    pending: t('待核验', 'Pending'),
    confirmed: t('已确认', 'Confirmed'),
    failed: t('已回滚', 'Reverted'),
    dismissed: t('已手动解除', 'Dismissed'),
  }
  return (
    <section className="vx-card hx-card hx-explain" id="wallet-history">
      <h2>{t('本机操作记录', 'Local activity')}</h2>
      <p>{t('仅此浏览器、系列与签名账户。', 'This browser, series and signing account only.')}</p>
      {pending && (
        <div className="hx-check">
          <p>
            {t('请先核实原交易，避免重复提交。', 'Verify the original transaction before continuing.')}
          </p>
          <label className="hx-field">
            {t('交易哈希', 'Transaction hash')}
            <input
              type="text"
              aria-invalid={!!hash.trim() && !isHash(hash.trim())}
              value={hash}
              onChange={(e) => edit(e.target.value)}
              placeholder={pending.hash || '0x…'}
            />
          </label>
          <button
            className="hx-button"
            disabled={busy || !(pending.hash || hash)}
            onClick={() => attempt()}
          >
            {t('复核链上回执', 'Check receipt')}
          </button>
          {pending.status === 'unknown' && now >= pending.time / 1000 + 120 && (
            <>
              <label>
                <input type="checkbox" checked={accept} onChange={(e) => agree(e.target.checked)} />
                {t(
                  '我已在钱包和链上检查，确认没有发出或待处理的交易。',
                  'I checked my wallet and the chain and found no submitted or pending transaction.',
                )}
              </label>
              <button className="hx-button" disabled={busy || !accept} onClick={() => attempt(true)}>
                {t('手动解除本机锁定', 'Dismiss local hold')}
              </button>
            </>
          )}
          {issue && <p role="alert">{issue}</p>}
        </div>
      )}
      {!rows.length && <p>{t('暂无记录。', 'No records yet.')}</p>}
      {rows.map((row) => (
        <details key={row.id} className="hx-log">
          <summary>
            {actions[row.intent.action][Number(en)]}
            <span>{labels[row.status]}</span>
          </summary>
          <p>{utc(Math.floor(row.time / 1000), true)} UTC</p>
          {row.hash && (
            <CopyValue en={en} text={row.hash} title={t('复制交易哈希', 'Copy transaction hash')}>
              {short(row.hash)}
            </CopyValue>
          )}
          {row.receipt && (
            <p>
              #{row.receipt.inclusion.height} · {gas(row.receipt.gasPaidWei)} ETH
            </p>
          )}
        </details>
      ))}
    </section>
  )
}
