'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { isHash, type Address, type Hash } from 'viem'
import {
  ArrowUpRight,
  Box,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  LoaderCircle,
  Search,
  ShieldCheck,
  WalletCards,
} from 'lucide-react'
import { useWallet } from '@/components/wallet'
import { WalletPaused } from '../wallet-paused'
import { short } from '@/web3/client'
import { networks } from '@/web3/networks'
import { useSeries, seriesName } from './series'
import { examples } from '@/v3/examples'
import { SignedPrices } from './observation'
import { inspectV3Receipt } from '@/v3/receipt'
import { entries, dismissV3, reconcileV3, unresolved, type Entry } from '@/v3/checkout'
import type { V3Book, V3Portfolio, V3Receipt, V3Intent } from '@/v3/types'
import { language, navigate, CopyValue, pathPrefix } from '../agents/common'
import { Coin, actionName, gas, marketUrl, problem, px, state, usd, utc, verifyUrl } from './format'
import { GasLink } from './ticket'

type AccountProps = {
  en: boolean
  book?: V3Book
  portfolio?: V3Portfolio
  refresh: () => void
  now: number
}
function Activity({
  en,
  owner,
  refresh,
  now,
}: Pick<AccountProps, 'en' | 'refresh' | 'now'> & { owner: Address }) {
  const t = language(en)
  const { slug, net } = useSeries()
  const [rows, list] = useState<Entry[]>()
  const [message, report] = useState('')
  const [hash, edit] = useState<{ id: string; value: string }>()
  const [busy, pending] = useState(false)
  const [confirm, accept] = useState<string>()
  useEffect(() => {
    const sync = () => {
      try {
        list(entries(owner, net))
      } catch (e) {
        report(problem(e, en))
      }
    }
    const timer = setTimeout(sync, 0)
    window.addEventListener('storage', sync)
    window.addEventListener('px:v3:activity', sync)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('storage', sync)
      window.removeEventListener('px:v3:activity', sync)
    }
  }, [owner, en, net])
  const labels = {
    confirmed: t('已确认', 'Confirmed'),
    failed: t('已回滚', 'Reverted'),
    unknown: t('需核对钱包', 'Check wallet'),
    pending: t('待核验', 'Pending'),
    dismissed: t('已手动解除', 'Manually cleared'),
  }
  const handle = async (row: Entry, clear = false) => {
    if (busy) return
    pending(true)
    report('')
    try {
      if (clear) {
        if (confirm !== row.id) return
        await dismissV3(row)
      } else {
        const value = (hash?.id === row.id ? hash.value.trim().toLowerCase() : '') || row.hash || ''
        if (!isHash(value))
          return report(t('请粘贴完整交易哈希。', 'Paste the complete transaction hash.'))
        const r = await reconcileV3(row, value)
        report(labels[r.status])
        refresh()
      }
      accept(undefined)
      edit(undefined)
    } catch (e) {
      report(problem(e, en))
    } finally {
      pending(false)
    }
  }
  return (
    <section className="vx-card vx-block">
      <h2>{t('本机交易记录', 'Local activity')}</h2>
      <p>
        {t(
          '仅保存此浏览器最近 120 笔请求。持仓和余额取自链上。',
          'Up to 120 recent requests on this browser. Positions and balances come from the chain.',
        )}
      </p>
      {message && (
        <div role="status" className="vx-note">
          {message}
        </div>
      )}
      {rows?.length === 0 && (
        <div className="vx-empty">
          {t('此钱包在当前浏览器暂无交易记录。', 'No activity for this wallet on this browser.')}
        </div>
      )}
      {rows?.map((row) => (
        <article className="vx-record" key={row.id}>
          <div className="vx-between">
            <div>
              <b>
                {actionName(row.intent.action, en)}{' '}
                {'marketId' in row.intent && '#' + row.intent.marketId}{' '}
                {'side' in row.intent && row.intent.shares + ' ' + row.intent.side}
              </b>
              <small>
                {utc(Math.floor(row.time / 1000))} UTC · {labels[row.status]}
              </small>
            </div>
            {row.hash && (
              <a className="vx-textlink" href={verifyUrl(row.hash, en, slug)}>
                {short(row.hash)}
                <ChevronRight size={14} />
              </a>
            )}
          </div>
          {unresolved(row) && (
            <div className="vx-pending">
              <input
                placeholder={
                  row.hash ? t('如已加速，粘贴替代哈希', 'Replacement hash if sped up') : '0x…'
                }
                aria-label={t('钱包返回的交易哈希', 'Wallet transaction hash')}
                value={hash?.id === row.id ? hash.value : ''}
                onChange={(e) => edit({ id: row.id, value: e.target.value })}
              />
              <button className="ax-secondary" disabled={busy} onClick={() => handle(row)}>
                {t('核对并更新状态', 'Check & update')}
              </button>
              <details>
                <summary>{t('钱包取消或返回异常', 'Wallet canceled or unresponsive')}</summary>
                <p>
                  {t(
                    '如果交易仍在等待打包，请勿重新提交。解除仅移除本机拦截，无法撤销链上请求。至少等待两分钟。',
                    'Do not resubmit a pending transaction. Clearing only removes this local lock. It cannot cancel the on-chain request. Wait at least two minutes.',
                  )}
                </p>
                <label className="vx-accept">
                  <input
                    type="checkbox"
                    checked={confirm === row.id}
                    onChange={(e) => accept(e.target.checked ? row.id : undefined)}
                  />
                  {t(
                    '已独立核实钱包中没有待处理的对应请求。',
                    'I verified that the wallet has no open request for this action.',
                  )}
                </label>
                <button
                  className="ax-secondary"
                  disabled={busy || confirm !== row.id || now * 1000 < row.time + 120000}
                  onClick={() => handle(row, true)}
                >
                  {t('解除本机拦截', 'Clear local lock')}
                </button>
              </details>
            </div>
          )}
        </article>
      ))}
    </section>
  )
}
export function Portfolio({ book, portfolio, en, refresh, now }: AccountProps) {
  const { slug, query } = useSeries()
  const { session, show, wallet, ready, blocked } = useWallet()
  const t = language(en)
  const positions = portfolio?.positions.filter((p) => BigInt(p.yes) || BigInt(p.no)) || []
  const open = positions.filter((p) => !p.claimed).length
  if (blocked)
    return (
      <section className="vx-card vx-no-wallet vx-paused">
        <WalletCards size={32} />
        <h1>{t('持仓查询已暂停', 'Portfolio access paused')}</h1>
        <WalletPaused en={en} />
        <div className="vx-browse-actions">
          <a className="vx-primary" href={navigate(en) + query}>
            {t('查看市场', 'View markets')}
          </a>
          <a className="vx-textlink" href={navigate(en) + 'verify/' + query}>
            {t('核验公开回执', 'Check a public receipt')}
          </a>
        </div>
      </section>
    )
  if (!session || session.chainId !== 84538453)
    return (
      <div className="vx-card vx-no-wallet">
        <WalletCards size={34} />
        <h1>{t('我的持仓', 'Portfolio')}</h1>
        <p>
          {t(
            '使用 Base Vibenet 钱包查看测试 pxUSDC、持仓和待核验交易。',
            'Connect your Base Vibenet wallet for balances, positions and pending transactions.',
          )}
        </p>
        <button
          className="vx-primary"
          type="button"
          disabled={!ready}
          onClick={() => show(84538453, !!session)}
        >
          {t('钱包登录', 'Connect wallet')}
        </button>
      </div>
    )
  return (
    <div className="vx-two">
      <div className="vx-stack">
        <section className="vx-card vx-block">
          <div className="vx-between">
            <h1>{t('我的持仓', 'Portfolio')}</h1>
            <span>{short(session.address)}</span>
          </div>
          <div className="vx-card-balance">
            <span>{t('可用余额', 'Available balance')}</span>
            <b>
              {portfolio ? px(portfolio.balanceMicro, 2) : '—'} <small>pxUSDC</small>
            </b>
          </div>
          <dl className="vx-facts">
            <div>
              <dt>{t('Gas 余额', 'Gas balance')}</dt>
              <dd>{portfolio ? gas(portfolio.gasBalanceWei) : '—'} ETH</dd>
            </div>
            <div>
              <dt>{t('未兑付持仓', 'Unredeemed positions')}</dt>
              <dd>{open}</dd>
            </div>
            <div>
              <dt>{t('下一订单序号', 'Next nonce')}</dt>
              <dd>{portfolio?.nonce ?? '—'}</dd>
            </div>
          </dl>
          <div className="vx-between">
            <GasLink en={en} />
            <a href={navigate(en) + query} className="vx-textlink">
              {t('前往市场', 'Trade')} <ArrowUpRight size={15} />
            </a>
          </div>
          {!wallet && (
            <button onClick={() => show(84538453, true)} className="ax-secondary">
              {t('重新连接钱包', 'Reconnect wallet')}
            </button>
          )}
        </section>
        <section className="vx-card vx-block">
          <h2>{t('链上份额', 'On-chain positions')}</h2>
          {!portfolio ? (
            <button className="ax-secondary" onClick={refresh}>
              {t('刷新持仓', 'Refresh positions')}
            </button>
          ) : !positions.length ? (
            <div className="vx-empty">
              {t('暂无持仓，首笔交易后会显示在这里。', 'Your first position will appear here.')}
            </div>
          ) : (
            positions.map((p) => {
              const m = book?.markets.find((m) => m.marketId === p.marketId)
              return (
                <a
                  className="vx-position"
                  key={p.marketId}
                  href={
                    marketUrl(p.marketId, en, slug) +
                    (m?.status === 'open' ? '&action=sell&side=' + (p.yes === '0' ? 'NO' : 'YES') : '')
                  }
                >
                  {m && <Coin asset={m.asset} />}
                  <span>
                    <b>{m ? m.asset + ' ≥ ' + usd(m.targetE8) : '#' + p.marketId}</b>
                    <small>
                      {p.yes} YES · {p.no} NO
                    </small>
                  </span>
                  <span>
                    {p.claimed ? px(p.payoutMicro) + ' pxUSDC' : m && state(m, en)}
                    <small>
                      {p.claimed
                        ? t('已兑付', 'Claimed')
                        : m?.result
                          ? t('领取', 'Claim')
                          : m?.status === 'closed'
                            ? t('结算', 'Settle')
                            : t('卖出', 'Sell')}
                    </small>
                  </span>
                  <ChevronRight size={16} />
                </a>
              )
            })
          )}
        </section>
      </div>
      <Activity en={en} key={session.address} owner={session.address} now={now} refresh={refresh} />
    </div>
  )
}
function Sample({ en, selected }: { en: boolean; selected?: string }) {
  const item = useSeries()
  const { slug, net, apiPath } = item
  const { blocked } = useWallet()
  const t = language(en)
  return (
    <section className="vx-card vx-block">
      <div className="vx-between">
        <h2>{slug === 'v3' ? t('V3 测试网实测', 'V3 testnet run') : seriesName(item, en)}</h2>
        <a
          className="vx-textlink"
          href={pathPrefix + (slug === 'v3' ? '/evidence/v3.json' : '/api/v31/series/')}
          target="_blank"
          rel="noreferrer"
        >
          {t('验收记录', 'Evidence')} <ExternalLink size={13} />
        </a>
      </div>
      <p>
        {slug !== 'v3'
          ? t(
              '请输入直接调用此市场合约的交易哈希。',
              'Enter the hash of a direct transaction with this market contract.',
            )
          : t(
              '选择一笔直接调用市场合约的公开测试交易，向 Base Vibenet RPC 核验。',
              'Choose a direct market transaction to verify against Base Vibenet RPC.',
            )}
      </p>
      {blocked ? (
        <p>
          {t(
            '这里只核验直接交易。查看代理合约余额和授权范围，请使用',
            'Only direct transactions can be verified here. For agent contract balances and permissions, use ',
          )}
          <a className="vx-textlink" href={navigate(en) + 'delegate/?series=' + slug}>
            {t('钱包查询', 'Wallet lookup')}
          </a>
          {t('。', '.')}
        </p>
      ) : (
        <p>
          <a className="vx-textlink" href={navigate(en) + 'delegate/?series=' + slug + '#wallet-history'}>
            {t('授权钱包交易', 'Agent wallet transactions')}
          </a>
          {t(
            '请用原签名账户在原浏览器的本机记录中核验。跨设备核验需用 SDK、原始意图、复核方案和哈希。',
            ' require the original signing account and activity on the same browser. On another device use the SDK with the saved intent, reviewed plan and hash.',
          )}
        </p>
      )}
      {slug === 'v3' &&
        examples.map(({ action, hash }) => (
          <a
            className="vx-sample"
            key={hash}
            href={verifyUrl(hash, en)}
            aria-current={hash === selected ? 'page' : undefined}
          >
            <span>
              {action === 'settleShared'
                ? t('复用价格结算', 'Shared price')
                : actionName(action as V3Intent['action'], en)}
            </span>
            <span>
              {short(hash)}
              <ChevronRight size={14} />
            </span>
          </a>
        ))}
      <dl className="vx-facts">
        <div>
          <dt>{t('市场合约', 'Market')}</dt>
          <dd>
            <CopyValue
              en={en}
              text={net.address}
              title={t('复制市场合约', 'Copy market contract') + ' ' + short(net.address)}
            >
              {short(net.address)}
            </CopyValue>
          </dd>
        </div>
        <div>
          <dt>{t('预言机', 'Oracle')}</dt>
          <dd>
            <CopyValue
              en={en}
              text={net.oracle}
              title={t('复制预言机', 'Copy oracle') + ' ' + short(net.oracle)}
            >
              {short(net.oracle)}
            </CopyValue>
          </dd>
        </div>
      </dl>
      <div className="vx-between">
        <a href={apiPath + 'contract/'} target="_blank" rel="noreferrer" className="vx-textlink">
          ABI · JSON <ExternalLink size={13} />
        </a>
        <a href={networks[84538453].explorer} target="_blank" rel="noreferrer" className="vx-textlink">
          {t('区块浏览器', 'Explorer')} <ExternalLink size={13} />
        </a>
      </div>
    </section>
  )
}
function Details({ r, en }: { r: V3Receipt; en: boolean }) {
  const { catalogue, slug, apiPath } = useSeries()
  const t = language(en)
  const event = r.marketId ? catalogue[r.marketId - 1] : undefined
  const values = [
    [t('动作', 'Action'), actionName(r.action, en) + (r.marketId ? ' · #' + r.marketId : '')],
    [t('市场条件', 'Threshold'), event && event.asset + '/USD ≥ ' + usd(event.targetE8)],
    [t('份额', 'Shares'), r.shares && r.shares + ' ' + r.side],
    [t('金额', 'Amount'), r.amountMicro !== undefined ? px(r.amountMicro) + ' pxUSDC' : undefined],
    [t('结果', 'Outcome'), r.result],
    [t('中位价', 'Price'), r.priceE8 && r.priceE8 !== '0' ? usd(r.priceE8) : undefined],
    [t('价格来源市场', 'Price locked by'), r.sourceMarketId ? '#' + r.sourceMarketId : undefined],
    [t('所在区块', 'Block'), r.inclusion.height + ' · ' + utc(r.inclusion.time, true) + ' UTC'],
    [t('确认数', 'Confirmations'), r.confirmations],
    [t('执行费', 'Execution fee'), gas(r.gasPaidWei) + ' ETH'],
  ]
  return (
    <div className="vx-proof">
      <h2 className={r.status === 'confirmed' ? 'vx-win' : 'vx-loss'}>
        {r.status === 'confirmed' ? <CheckCircle2 size={20} /> : <CircleAlert size={20} />}
        {r.status === 'confirmed'
          ? t('已核对链上成交', 'Verified inclusion')
          : t('交易已回滚', 'Transaction reverted')}
      </h2>
      <dl className="vx-facts">
        {values.map(
          ([k, v]) =>
            v && (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ),
        )}
      </dl>
      <SignedPrices key={r.hash} r={r} en={en} />
      {[
        [t('交易哈希', 'Transaction hash'), r.hash],
        [t('发起钱包', 'Wallet'), r.from],
        [t('调用数据摘要', 'Input hash'), r.inputHash],
        [t('区块哈希', 'Block hash'), r.inclusion.hash],
        [t('证据摘要', 'Evidence hash'), r.proofHash],
      ].map(
        ([k, v]) =>
          v && (
            <div key={k}>
              <div className="vx-between">
                {k}
                <CopyValue iconOnly title={t('复制', 'Copy ') + k} text={v} en={en} />
              </div>
              <code className="vx-hash">{v}</code>
            </div>
          ),
      )}
      <p>
        {t(
          '已核对合约、调用数据、事件和区块归属。请与本地签名前保存的订单比对。测试网可能重置。',
          'Checked the deployment, input, logs and inclusion. Compare with your saved intent. This testnet can reset.',
        )}
      </p>
      <div className="vx-between">
        <a
          className="vx-textlink"
          href={apiPath + 'receipt/?hash=' + r.hash}
          target="_blank"
          rel="noreferrer"
        >
          JSON <ExternalLink size={15} />
        </a>
        <CopyValue
          text={new URL(verifyUrl(r.hash, en, slug), location.origin).href}
          en={en}
          title={t('复制链接', 'Copy link')}
        >
          {t('复制链接', 'Copy link')}
        </CopyValue>
        {r.marketId && (
          <a className="vx-textlink" href={marketUrl(r.marketId, en, slug)}>
            {t('打开市场', 'View market')} #{r.marketId} <ChevronRight size={14} />
          </a>
        )}
      </div>
    </div>
  )
}
export function Verification({ en, initial, ready }: { en: boolean; initial: string; ready: boolean }) {
  const { net } = useSeries()
  const t = language(en)
  const [hash, edit] = useState('')
  const [receipt, set] = useState<V3Receipt>()
  const [busy, pending] = useState(false)
  const [message, warn] = useState('')
  const seq = useRef(0)
  const lookup = useCallback(
    async (value: string) => {
      const id = ++seq.current
      const hash = value.trim().toLowerCase()
      edit(hash)
      set(undefined)
      warn('')
      if (!isHash(hash))
        return warn(
          language(en)(
            '请输入以 0x 开头的完整交易哈希。',
            'Enter a complete transaction hash starting with 0x.',
          ),
        )
      pending(true)
      try {
        const r = await inspectV3Receipt(hash as Hash, net)
        if (id === seq.current) set(r)
      } catch (e) {
        if (id === seq.current) warn(problem(e, en))
      } finally {
        if (id === seq.current) pending(false)
      }
    },
    [en, net],
  )
  const invalidate = useCallback(() => {
    seq.current++
  }, [])
  useEffect(() => {
    if (!initial) return
    const h = setTimeout(() => void lookup(initial), 0)
    return () => {
      clearTimeout(h)
      invalidate()
    }
  }, [initial, lookup, invalidate])
  return (
    <div className="vx-two">
      <section className="vx-card vx-block">
        <h1>
          <ShieldCheck size={24} />
          {t('交易核验', 'Verify transaction')}
        </h1>
        <p>
          {t(
            '输入 V3 测试 pxUSDC 交易哈希，无需登录或签名。',
            'Enter an OddsFlock V3 test pxUSDC transaction hash. No login or signature needed.',
          )}
        </p>
        <form
          className="vx-verify"
          onSubmit={(e) => {
            e.preventDefault()
            void lookup(hash)
          }}
        >
          <input
            value={hash}
            disabled={!ready}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={t('交易哈希', 'Transaction hash')}
            spellCheck={false}
            placeholder="0x…"
            onChange={(e) => {
              edit(e.target.value)
              set(undefined)
              warn('')
              pending(false)
              seq.current++
            }}
          />
          <button className="vx-primary" type="submit" disabled={busy || !hash}>
            {busy ? <LoaderCircle size={17} className="ax-spin" /> : <Search size={16} />}
            {t('核验', 'Verify')}
          </button>
        </form>
        {message && (
          <p role="alert" className="vx-warning">
            {message}
          </p>
        )}
        {receipt ? (
          <Details r={receipt} en={en} />
        ) : (
          !busy && (
            <div className="vx-verify-empty">
              <Box size={32} />
              {t(
                '可核验领币、买卖、结算和兑付。',
                'Check a faucet transfer, trade, settlement or claim.',
              )}
            </div>
          )
        )}
        <a className="vx-textlink" href={pathPrefix + '/web3/receipts/?lang=' + (en ? 'en' : 'zh')}>
          {t('核验 V2 原生 ETH 交易', 'Verify a V2 native ETH order')}
          <ArrowUpRight size={15} />
        </a>
      </section>
      <Sample en={en} selected={receipt?.hash} />
    </div>
  )
}
