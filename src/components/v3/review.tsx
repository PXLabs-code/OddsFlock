'use client'
import { keccak256 } from 'viem'
import { useLayoutEffect, useRef, useState } from 'react'
import { CheckCircle2, ChevronRight, LoaderCircle, ShieldCheck, TriangleAlert } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { useWallet } from '@/components/wallet'
import { watchWallet, short } from '@/web3/client'
import {
  entries,
  unresolved,
  previewV3,
  requestV3,
  reconcileV3,
  type Ticket,
  type Entry,
} from '@/v3/checkout'
import { useSeries } from './series'
import type { V3Intent, V3Market, V3Receipt, V3Evidence } from '@/v3/types'
import { ServiceError } from '@/agents/protocol'
import { language, navigate } from '../agents/common'
import { actionName, gas, problem, px, usd, utc, verifyUrl } from './format'

type ReviewState = {
  phase: 'preparing' | 'check' | 'signing' | 'wallet' | 'confirming' | 'result' | 'error'
  ticket?: Ticket
  row?: Entry
  receipt?: V3Receipt
  error?: string
}
export function useReview(
  en: boolean,
  selected: V3Market,
  now: number,
  refresh: () => void,
  evidence?: V3Evidence,
  stale = false,
) {
  const { net, slug, query } = useSeries()
  const t = language(en)
  const { wallet, session } = useWallet()
  const [state, update] = useState<ReviewState>()
  const seq = useRef(0),
    running = useRef(false)
  const ticket = state?.ticket
  const m = ticket?.market
  const previous = useRef({ wallet, session })
  const remaining = ticket ? Math.max(0, ticket.expires / 1000 - now) : 0
  const close = () => {
    seq.current++
    running.current = false
    update(undefined)
  }
  useLayoutEffect(() => {
    const stop = () => {
      seq.current++
      running.current = false
    }
    const changed = () => {
      stop()
      update((old) =>
        old && ['preparing', 'check', 'signing'].includes(old.phase)
          ? { phase: 'error', error: problem(new Error('SESSION_CHANGED'), en) }
          : old && ['confirming', 'wallet'].includes(old.phase)
            ? { phase: 'error', row: old.row, error: problem(new Error('PENDING'), en) }
            : old,
      )
    }
    // A cross-tab logout or expired session can change identity without a provider event.
    const was = previous.current
    previous.current = { wallet, session }
    if (was.wallet !== wallet || was.session !== session) {
      const id = seq.current
      queueMicrotask(() => {
        if (id === seq.current) changed()
      })
    }
    const off = wallet ? watchWallet(wallet.provider, changed, changed) : null
    return () => {
      off?.()
      stop()
    }
  }, [wallet, session, en])
  const [accepted, accept] = useState(false)
  const stage = state?.phase
  useLayoutEffect(() => {
    // Reject a checked review if a refresh lost the verified book. Once
    // the request is already in the wallet, keep its recovery path intact.
    if (!stale || (stage !== 'preparing' && stage !== 'check' && stage !== 'signing')) return
    const id = ++seq.current
    running.current = false
    queueMicrotask(() => {
      if (seq.current !== id) return
      accept(false)
      update({ phase: 'error', error: problem(new Error('STALE_BLOCK'), en) })
    })
  }, [stale, stage, en])
  const start = async (intent: V3Intent) => {
    if (stale || running.current || !session || !wallet || state || session.address !== intent.from)
      return
    const id = ++seq.current
    running.current = true
    accept(false)
    update({ phase: 'preparing' })
    try {
      if (entries(session.address, net).some(unresolved)) throw new Error('PENDING')
      const ticket = await previewV3(intent, session, selected, evidence, net)
      if (id === seq.current) update({ phase: 'check', ticket })
    } catch (e) {
      if (id === seq.current) update({ phase: 'error', error: problem(e, en) })
    } finally {
      if (id === seq.current) running.current = false
    }
  }
  const sign = async () => {
    if (
      !wallet ||
      !session ||
      state?.phase !== 'check' ||
      !ticket ||
      running.current ||
      !accepted ||
      stale ||
      !remaining
    )
      return
    if (
      ticket.session.address !== session.address ||
      ticket.session.expiresAt !== session.expiresAt ||
      session.chainId !== net.chainId
    )
      return close()
    running.current = true
    const id = ++seq.current
    const current = () => id === seq.current
    update({ phase: 'signing', ticket })
    try {
      const { record, saved } = await requestV3(wallet.provider, ticket, current, () => {
        if (current()) update({ phase: 'wallet', ticket })
      })
      if (!current()) return
      if (!saved || !record.hash)
        return update({ phase: 'error', row: record, error: problem(new Error('STORAGE'), en) })
      update({ phase: 'confirming', row: record })
      for (let count = 0; count < 9 && current(); count++) {
        await new Promise((done) => setTimeout(done, count ? 2500 : 1200))
        if (!current()) return
        try {
          const receipt = await reconcileV3(record, record.hash)
          if (current()) {
            update({ phase: 'result', receipt, row: record })
            refresh()
          }
          return
        } catch (e) {
          if (e instanceof ServiceError && e.code === 'RECEIPT_PENDING') continue
          if (current()) update({ phase: 'error', row: record, error: problem(e, en) })
          return
        }
      }
      if (current())
        update({ phase: 'error', row: record, error: problem(new Error('RECEIPT_PENDING'), en) })
    } catch (e) {
      if (current()) update({ phase: 'error', error: problem(e, en) })
    } finally {
      if (current()) running.current = false
    }
  }
  if (!state) return { start, dialog: null }
  const { phase, row, receipt } = state
  const intent = ticket?.intent
  const messages = {
    preparing: t('核对报价和账户…', 'Checking quote and wallet…'),
    signing: t('正在直接向链上复核…', 'Verifying directly with the network…'),
    wallet: t('请在钱包中核对并确认', 'Review and confirm in your wallet'),
    confirming: t('等待两个区块确认…', 'Waiting for two confirmations…'),
    result:
      receipt?.status === 'confirmed'
        ? t('交易已确认', 'Transaction confirmed')
        : t('交易已回滚', 'Transaction reverted'),
    check: t('核对交易', 'Review transaction'),
    error: t('需要重新核验', 'Review required'),
  }
  return {
    start,
    dialog: (
      <Dialog
        open
        onOpenChange={(v) => {
          if (!v) close()
        }}
      >
        <DialogContent className="vx-dialog" aria-describedby="vx-risk">
          <DialogTitle className="vx-dialog-title">
            {phase === 'check' ? (
              <ShieldCheck size={22} />
            ) : phase === 'error' || receipt?.status === 'failed' ? (
              <TriangleAlert size={22} />
            ) : phase === 'result' ? (
              <CheckCircle2 size={22} />
            ) : (
              <LoaderCircle className="ax-spin" size={20} />
            )}
            {messages[phase]}
          </DialogTitle>
          <DialogDescription id="vx-risk">
            Base Vibenet · 84538453 · {t('仅测试资产，无现金价值', 'Test assets with no cash value')}
          </DialogDescription>
          {ticket && intent && phase === 'check' && (
            <>
              <dl className="vx-facts">
                <div>
                  <dt>{t('操作', 'Action')}</dt>
                  <dd>
                    {actionName(intent.action, en)}{' '}
                    {'side' in intent && intent.shares + ' ' + intent.side}
                  </dd>
                </div>
                {'marketId' in intent && m && (
                  <>
                    <div>
                      <dt>
                        {t('市场', 'Market')} #{intent.marketId}
                      </dt>
                      <dd>
                        {m.asset} ≥ {usd(m.targetE8)}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('截止', 'Close')}</dt>
                      <dd>{utc(m.closesAt, true)} UTC</dd>
                    </div>
                  </>
                )}
                {'side' in intent && (
                  <>
                    <div>
                      <dt>
                        {intent.action === 'buy'
                          ? t('最多支付', 'Max cost')
                          : t('最少收回', 'Min proceeds')}
                      </dt>
                      <dd>{px(intent.limitMicro)} pxUSDC</dd>
                    </div>
                    <div>
                      <dt>{t('订单序号', 'Order nonce')}</dt>
                      <dd>{intent.expectedNonce}</dd>
                    </div>
                  </>
                )}
                {(intent.action === 'claim' || intent.action === 'faucet') && (
                  <div>
                    <dt>{t('到账', 'Receive')}</dt>
                    <dd>{px(ticket.plan.simulationResult)} pxUSDC</dd>
                  </div>
                )}
                {intent.action === 'voidMarket' && (
                  <div>
                    <dt>{t('每份兑付', 'Per share')}</dt>
                    <dd>{t('0.5 pxUSDC，不按成本退款', '0.5 pxUSDC, independent of cost')}</dd>
                  </div>
                )}
                {intent.action === 'settle' && m && (
                  <>
                    <div>
                      <dt>{t('价格时间', 'Candle end')}</dt>
                      <dd>{utc(m.candleEndsAt, true)} UTC</dd>
                    </div>
                    {ticket.settlement && (
                      <div>
                        <dt>{t('三方中位价', 'Median price')}</dt>
                        <dd>{usd(ticket.settlement.priceE8)}</dd>
                      </div>
                    )}
                    <div>
                      <dt>{t('结算凭证', 'Proof')}</dt>
                      <dd>
                        {intent.proof === '0x' ? '#' + m.sourceMarketId : short(keccak256(intent.proof))}
                      </dd>
                    </div>
                  </>
                )}
                {intent.action === 'settle' && (
                  <div>
                    <dt>{t('结算结果', 'Outcome')}</dt>
                    <dd>{ticket.plan.simulationResult === '1' ? 'YES' : 'NO'}</dd>
                  </div>
                )}
                <div>
                  <dt>{t('执行费估算', 'Est. execution fee')}</dt>
                  <dd>{gas(ticket.plan.feeWei)} ETH</dd>
                </div>
                <div>
                  <dt>{t('转出 ETH', 'ETH sent')}</dt>
                  <dd>0 ETH</dd>
                </div>
                <div>
                  <dt>{t('钱包', 'Wallet')}</dt>
                  <dd>{short(intent.from)}</dd>
                </div>
              </dl>
              <details className="vx-details">
                <summary>{t('合约和调用数据', 'Contract and calldata')}</summary>
                <code>{net.address}</code>
                <code>{ticket.plan.transaction.data}</code>
              </details>
              <label className="vx-accept">
                <input type="checkbox" checked={accepted} onChange={(e) => accept(e.target.checked)} />
                {t(
                  '我已核对测试网和交易内容。钱包会显示最终费用，可能含额外网络费。',
                  'I checked the test network and order. Review the final fees in the wallet, including any additional network charges.',
                )}
              </label>
              <button className="vx-primary" onClick={sign} disabled={stale || !accepted || !remaining}>
                {remaining
                  ? t('在钱包中确认', 'Confirm in wallet') + ' · ' + Math.floor(remaining) + 's'
                  : t('报价过期，请重新核对', 'Expired. Review again.')}
              </button>
            </>
          )}
          {phase === 'wallet' && (
            <p>
              {t(
                '已请求钱包签名。即使关闭此处，也请检查钱包，勿重复提交。',
                'Check the wallet before retrying, even if you close this window.',
              )}
            </p>
          )}
          {state.error && <p role="alert">{state.error}</p>}
          {row?.hash && (
            <>
              <code className="vx-hash">{row.hash}</code>
              <a className="vx-textlink" href={verifyUrl(row.hash, en, slug)}>
                {t('打开交易核验', 'Check this receipt')}
                <ChevronRight size={15} />
              </a>
            </>
          )}
          {phase === 'error' && (
            <a href={navigate(en) + 'positions/' + query} className="vx-textlink">
              {t('持仓与待核验记录', 'Portfolio & pending activity')}
              <ChevronRight size={15} />
            </a>
          )}
          {(phase === 'result' || phase === 'error') && (
            <button className="ax-secondary" onClick={close}>
              {t('关闭', 'Close')}
            </button>
          )}
        </DialogContent>
      </Dialog>
    ),
  }
}
