'use client'
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { getAddress, isAddress, zeroAddress, type Address } from 'viem'
import {
  ArrowUpRight,
  Box,
  ChevronRight,
  Eye,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  WalletCards,
} from 'lucide-react'
import {
  createDelegateClient,
  type DelegateState,
  type V3Order,
} from '../../../packages/agent-client/delegate'
import { seriesBySlug, type MarketSeries } from '@/v31/series/registry'
import { short } from '@/web3/client'
import { delegateUnresolved } from '@/v31/wallet-checkout'
import { CopyValue, language, navigate, useHydrated } from '../agents/common'
import { useWallet } from '../wallet'
import { WalletPaused } from '../wallet-paused'
import { marketUrl, px, usd, utc } from '../v3/format'
import { GasLink } from '../v3/ticket'
import { BadQuery, ChooseSeries, Stats, Wait } from './shared'
import { changeUrl, useHubParams } from './tabs'
import {
  delegateMessage,
  type Execute,
  useDelegateAction,
  useLocalHistory,
  WalletHistory,
} from './delegate-checkout'
import { Management, PolicyForm } from './policy'

const example = { series: 'btc-hour-a', wallet: '0xC977CEfeE019D52f67f64E8875b40EDa71deD058' }
const addr = (s: string) => (isAddress(s) && s !== zeroAddress ? getAddress(s) : undefined)
type Props = { series: MarketSeries; en: boolean }
type Controls = Props & {
  state: DelegateState
  execute: Execute
  now: number
  owner: boolean
  from: Address
}

function Trades({ series, en, state, execute, now, owner, from }: Controls) {
  const t = language(en)
  const open = state.positions.flatMap(({ marketId, yes, no, claimed }) => {
    const item = series.catalogue[marketId - 1]
    if (item.closesAt <= now || claimed) return []
    const sides = (['YES', 'NO'] as const).filter((s) =>
      owner
        ? (s === 'YES' ? yes : no) !== '0'
        : (s === 'YES' ? state.policy?.yesIds : state.policy?.noIds)?.includes(marketId),
    )
    return sides.length ? [{ marketId, item, sides, yes, no }] : []
  })
  const [selected, pick] = useState(open[0]?.marketId ?? 0),
    [direction, choose] = useState<'YES' | 'NO'>(open[0]?.sides[0] ?? 'YES')
  const [action, act] = useState<'buy' | 'sell'>(owner ? 'sell' : 'buy'),
    [quantity, input] = useState('1')
  const [error, warn] = useState(''),
    [busy, load] = useState(false)
  const enabled = useRef(false)
  useLayoutEffect(() => {
    enabled.current = true
    return () => {
      enabled.current = false
    }
  }, [])
  // Never move a draft to the next expiry or the opposite side automatically.
  const market = open.find((m) => m.marketId === selected)
  if (!selected && !open.length) return null
  const sides = market?.sides ?? []
  const side = sides.includes(direction) ? direction : undefined
  const shares = Number(quantity)
  const held = market && side ? (side === 'YES' ? market.yes : market.no) : '0'
  const valid =
    !!market &&
    !!side &&
    /^[1-9]\d{0,4}$/.test(quantity) &&
    shares <= 10000 &&
    (action === 'buy' || BigInt(shares) <= BigInt(held))
  async function review() {
    if (!market || !side || !valid || busy) return
    load(true)
    warn('')
    try {
      const order: V3Order = { marketId: market.marketId, side, action, shares }
      const q = await createDelegateClient(series.slug).quote(order)
      if (enabled.current)
        execute({
          ...order,
          from,
          wallet: state.wallet,
          expectedNonce: state.nonce,
          expectedMicro: q.amountMicro,
          limitMicro: q.amountMicro,
        })
    } catch (e) {
      if (enabled.current) warn(delegateMessage(e, en))
    } finally {
      if (enabled.current) load(false)
    }
  }
  return (
    <section className="vx-card hx-card hx-explain">
      <h2>
        <WalletCards size={17} />
        {owner ? t('减仓', 'Close a position') : t('代理交易', 'Agent trade')}
      </h2>
      <p>
        {t(
          '按本次报价执行，价格变化需重新复核。',
          'Exact quote only. A price change requires a fresh review.',
        )}
      </p>
      <label className="hx-field">
        {t('市场', 'Market')}
        <select
          disabled={busy || !open.length}
          value={market?.marketId ?? ''}
          onChange={(e) => {
            const next = open.find((m) => m.marketId === Number(e.target.value))
            if (!next) return
            pick(next.marketId)
            choose(next.sides[0])
            input('')
            warn('')
          }}
        >
          {!market && (
            <option value="" disabled>
              {t('请选择市场', 'Select a market')}
            </option>
          )}
          {open.map(({ marketId: id, item: m }) => (
            <option key={id} value={id}>
              #{id} {m.asset} ≥ {usd(m.targetE8)} · {utc(m.closesAt)}
            </option>
          ))}
        </select>
      </label>
      {market ? (
        <p>
          {t('交易截止', 'Trading closes')} · {utc(market.item.closesAt, true)} UTC
        </p>
      ) : (
        <p role="status">
          {open.length
            ? t(
                '已选市场已截止，请重新选择市场并填写份额。',
                'Selected market closed. Choose another market and enter shares again.',
              )
            : t(
                '已选市场已截止，当前没有其他可交易市场。',
                'Selected market closed. No other tradable markets are available.',
              )}
        </p>
      )}
      <div className="hx-pair">
        <label className="hx-field">
          {t('操作', 'Action')}
          <select
            disabled={!market || owner || busy}
            value={action}
            onChange={(e) => act(e.target.value === 'sell' ? 'sell' : 'buy')}
          >
            {!owner && <option value="buy">{t('买入', 'Buy')}</option>}
            <option value="sell">{t('卖出', 'Sell')}</option>
          </select>
        </label>
        <label className="hx-field">
          {t('方向', 'Side')}
          <select
            disabled={!market || busy}
            value={side ?? ''}
            onChange={(e) => choose(e.target.value === 'YES' ? 'YES' : 'NO')}
          >
            {!side && (
              <option value="" disabled>
                —
              </option>
            )}
            {sides.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      </div>
      <label className="hx-field">
        {t('整数份额', 'Whole shares')} · {t('持有', 'Held')} {held}
        <input
          inputMode="numeric"
          disabled={!market || busy}
          value={market ? quantity : ''}
          onChange={(e) => input(e.target.value)}
          aria-invalid={!!market && !valid}
        />
      </label>
      {market && !valid && quantity && (
        <p role="alert">
          {t(
            '请输入 1 至 10,000 之间的整数，卖出数量不可超过持仓。',
            'Use 1–10,000 whole shares. Sales cannot exceed your holdings.',
          )}
        </p>
      )}
      {market && error && (
        <div className="hx-alert" role="alert">
          {error}
        </div>
      )}
      <button className="hx-primary" disabled={busy || !valid} onClick={review}>
        {busy ? t('报价中…', 'Quoting…') : t('复核交易', 'Review trade')}
      </button>
    </section>
  )
}

function Holdings({
  en,
  series,
  state,
  from,
  execute,
  now,
  owner,
}: Omit<Controls, 'from'> & { from?: Address }) {
  const t = language(en)
  const rows = state.positions.filter((p) => p.yes !== '0' || p.no !== '0' || p.claimed)
  return (
    <section className="vx-card hx-card hx-explain">
      <h2>
        <Box size={17} />
        {t('钱包持仓', 'Wallet positions')} <span className="hx-count">{rows.length}</span>
      </h2>
      {!rows.length && <p>{t('本系列暂无持仓。', 'No positions in this series.')}</p>}
      {rows.map((pos) => {
        const id = pos.marketId
        const m = series.catalogue[id - 1]
        const permitted =
          owner ||
          ((pos.yes === '0' || state.policy?.yesIds.includes(id)) &&
            (pos.no === '0' || state.policy?.noIds.includes(id)))
        return (
          <div className="hx-holding" key={id}>
            <div>
              <a className="vx-textlink" href={marketUrl(id, en, series.slug)}>
                #{id} {m.asset} ≥ {usd(m.targetE8)}
                <ChevronRight size={14} />
              </a>
              <p>
                {utc(m.closesAt)} UTC · YES {pos.yes} · NO {pos.no}
              </p>
            </div>
            {pos.claimed ? (
              <span>{t('已领取', 'Claimed')}</span>
            ) : (
              m.closesAt <= now &&
              from &&
              permitted && (
                <button
                  className="hx-button"
                  onClick={() =>
                    execute({
                      from,
                      wallet: state.wallet,
                      expectedNonce: state.nonce,
                      marketId: id,
                      action: 'claim',
                    })
                  }
                >
                  {t('核实并领取', 'Check & claim')}
                </button>
              )
            )}
          </div>
        )
      })}
    </section>
  )
}

function AddressForm({ en, initial }: { en: boolean; initial?: Address }) {
  const t = language(en)
  const hydrated = useHydrated()
  const [input, edit] = useState<string>(initial ?? '')
  const value = addr(input)
  const invalid = !!input && !value
  return (
    <form
      className="hx-address"
      onSubmit={(e) => {
        e.preventDefault()
        if (value) changeUrl({ wallet: value })
      }}
    >
      <label className="hx-field">
        {t('授权钱包合约地址', 'Agent wallet contract')}
        <input
          spellCheck={false}
          autoComplete="off"
          disabled={!hydrated}
          aria-invalid={invalid}
          aria-describedby={invalid ? 'wallet-address-error' : undefined}
          placeholder={hydrated ? '0x…' : t('加载中…', 'Loading…')}
          value={input}
          onChange={(e) => edit(e.target.value.trim())}
        />
      </label>
      {invalid && (
        <small id="wallet-address-error" role="status">
          {t(
            '请核对合约地址。以 0x 开头，后接 40 位十六进制字符，注意大小写，不能全为零。',
            'Check the address and letter case. Use 0x followed by 40 hexadecimal characters, not all zeros.',
          )}
        </small>
      )}
      <button className="hx-button" disabled={!value || value === initial} type="submit">
        <Eye size={15} />
        {t('查看钱包', 'Load wallet')}
      </button>
    </form>
  )
}
function useStateRead(slug: string, wallet?: Address) {
  const [revision, refresh] = useReducer((v) => v + 1, 0)
  const key = slug + wallet + ':' + revision
  const [view, update] = useState<{ key: string; state?: DelegateState; error?: unknown }>()
  useEffect(() => {
    if (!wallet) return
    let current = true,
      busy = false
    const sync = async () => {
      if (!current || busy || document.hidden) return
      busy = true
      try {
        const state = await createDelegateClient(slug).read(wallet)
        if (current) update({ key, state })
      } catch (error) {
        if (current) update({ key, error })
      } finally {
        busy = false
      }
    }
    void sync()
    const timer = setInterval(sync, 45000)
    document.addEventListener('visibilitychange', sync)
    return () => {
      current = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [key, slug, wallet])
  return { refresh, ...(view?.key === key ? view : {}) }
}

function Workspace({ series, en, initial }: Props & { initial?: Address }) {
  const { session, wallet, show, ready, stage, blocked } = useWallet()
  const t = language(en)
  const { slug } = series
  const signer =
    !blocked && wallet && session?.chainId === series.net.chainId ? session.address : undefined
  const local = useLocalHistory(slug, signer)
  const [now, time] = useState(0)
  useEffect(() => {
    const tick = () => time(Math.floor(Date.now() / 1000))
    const timer = setInterval(tick, 1000),
      first = setTimeout(tick, 0)
    return () => {
      clearInterval(timer)
      clearTimeout(first)
    }
  }, [])
  const found = local?.rows.find(
    (r) => r.intent.action === 'deploy' && r.status === 'confirmed' && r.receipt?.wallet,
  )
  const address = initial ?? found?.receipt?.wallet
  const { state, error, refresh } = useStateRead(slug, address)
  const change = (target?: Address) => {
    if (target) changeUrl({ wallet: target }, true)
    refresh()
  }
  const { start, dialog } = useDelegateAction(en, slug, now, change, address)
  const canAct = signer && local && !local.failed && !local.rows.some(delegateUnresolved)
  const owner = !!state && !!canAct && signer === state.owner
  const agent =
    !!state &&
    !!canAct &&
    state.active &&
    state.policy &&
    now < state.policy.expiresAt &&
    signer === state.policy.agent
  const from = owner || agent ? signer : undefined
  const fallback =
    !blocked && !signer ? (
      <button
        className="hx-primary"
        disabled={!ready || !!stage}
        onClick={() => show(84538453, !!session)}
      >
        <WalletCards size={16} />
        {session ? t('重新连接钱包', 'Reconnect wallet') : t('钱包登录', 'Connect wallet')}
      </button>
    ) : null
  const controls = state && { en, series, state, owner, execute: start, now }
  return (
    <>
      <div className="hx-heading">
        <div>
          <h1>{blocked ? t('钱包查询', 'Wallet lookup') : t('Agent 授权钱包', 'Agent wallet')}</h1>
          <p>
            {blocked
              ? t(
                  '查看测试网合约的余额、持仓和授权范围，无需连接钱包。',
                  'Inspect testnet balances, positions and permissions without connecting a wallet.',
                )
              : t(
                  '所有者保留提款权，代理只能在授权范围内交易。',
                  'The owner controls withdrawals. Agents trade within on-chain limits.',
                )}
          </p>
        </div>
        <ChooseSeries
          slug={slug}
          en={en}
          disabled={!!dialog}
          onChange={(series) => changeUrl({ series, wallet: null })}
        />
      </div>
      {state && (
        <Stats
          items={[
            [t('可用余额', 'Balance'), px(state.balanceMicro), 'pxUSDC'],
            [
              t('累计买入', 'Lifetime buys'),
              px(state.spentMicro),
              state.policy ? t('上限 ', 'Cap ') + px(state.policy.budgetMicro) : 'pxUSDC',
            ],
            [
              t('今日买入', 'Daily buys'),
              px(state.dailySpentMicro),
              state.policy ? t('上限 ', 'Cap ') + px(state.policy.dailyMicro) : 'UTC',
            ],
            [
              t('已用风险额度', 'Risk used'),
              px(state.riskMicro),
              state.policy ? t('上限 ', 'Cap ') + px(state.policy.maxRiskMicro) : 'pxUSDC',
            ],
          ]}
        />
      )}
      <div className="hx-grid hx-wallet">
        <div className="hx-stack">
          <section className="vx-card hx-card hx-explain">
            <div className="hx-between">
              <h2>
                <ShieldCheck size={18} />
                {blocked
                  ? address === example.wallet && slug === example.series
                    ? t('示例钱包', 'Example wallet')
                    : t('查询合约钱包', 'Look up a contract wallet')
                  : t('独立合约钱包', 'Dedicated contract wallet')}
              </h2>
              {state && (
                <button className="hx-button" onClick={refresh}>
                  <RefreshCw size={14} />
                  {t('刷新', 'Refresh')}
                </button>
              )}
            </div>
            {blocked && !address && (
              <p>
                {t(
                  '选择市场系列，输入该系列的公开钱包合约地址。也可以直接查看 BTC 小时市场的示例。',
                  'Choose a series and enter its public wallet contract address, or open the hourly BTC example.',
                )}
              </p>
            )}
            <AddressForm key={address ?? ''} initial={address} en={en} />
            {found?.receipt?.wallet && found.receipt.wallet !== address && (
              <button
                className="vx-textlink"
                onClick={() => changeUrl({ wallet: found.receipt!.wallet! })}
              >
                {t('本机钱包', 'Local wallet')} · {short(found.receipt.wallet)}
              </button>
            )}
            {!address && !blocked && (
              <>
                <p>
                  {t(
                    '每个钱包只绑定一个市场系列。用独立账户部署后领取测试 pxUSDC，再为代理设置限额。部署和交易需要测试 ETH 支付 Gas。',
                    'One series per wallet. Deploy with a separate account, claim test pxUSDC and set limits for your agent. Actions require test ETH for gas.',
                  )}
                </p>
                {fallback ?? (
                  <button
                    className="hx-primary"
                    disabled={!canAct || !now}
                    onClick={() => signer && start({ from: signer, action: 'deploy' })}
                  >
                    <WalletCards size={16} />
                    {t('部署授权钱包', 'Deploy agent wallet')}
                  </button>
                )}
              </>
            )}
            {address &&
              !state &&
              (error ? (
                <div className="hx-alert" role="alert">
                  {t(
                    '未能核实钱包。请检查地址、系列及网络连接。',
                    'Wallet verification failed. Check the address, series and connection.',
                  )}
                  <button onClick={refresh}>{t('重试', 'Retry')}</button>
                </div>
              ) : (
                <Wait en={en} small failed={false} retry={refresh} />
              ))}
            {state && (
              <>
                <dl className="hx-facts">
                  <div>
                    <dt>{t('当前身份', 'Access')}</dt>
                    <dd>
                      {owner
                        ? t('所有者', 'Owner')
                        : agent
                          ? t('授权代理', 'Authorized agent')
                          : t('只读', 'Read only')}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('所有者', 'Owner')}</dt>
                    <dd>
                      <CopyValue en={en} text={state.owner}>
                        {short(state.owner)}
                      </CopyValue>
                    </dd>
                  </div>
                  <div>
                    <dt>{t('钱包合约', 'Wallet contract')}</dt>
                    <dd>
                      <CopyValue en={en} text={state.wallet}>
                        {short(state.wallet)}
                      </CopyValue>
                    </dd>
                  </div>
                  <div>
                    <dt>{t('授权状态', 'Delegation')}</dt>
                    <dd>
                      {state.active && state.policy && state.policy.expiresAt > now
                        ? t('生效中', 'Active')
                        : state.policy
                          ? t('已过期', 'Expired')
                          : t('未授权', 'Inactive')}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('持仓成本', 'Open cost')}</dt>
                    <dd>{px(state.openCostMicro)} pxUSDC</dd>
                  </div>
                  <div>
                    <dt>{t('累计亏损', 'Realized losses')}</dt>
                    <dd>{px(state.lossMicro)} pxUSDC</dd>
                  </div>
                  <div>
                    <dt>{t('区块', 'Block')} · Nonce</dt>
                    <dd>
                      #{state.block.height} · {state.nonce}
                    </dd>
                  </div>
                </dl>
                {state.policy &&
                  (!state.active || state.policy.expiresAt <= now) &&
                  signer === state.policy.agent && (
                    <p role="status">
                      {t(
                        '授权已过期。请联系所有者重新授权，当前只能查看。',
                        'Delegation expired. Ask the owner to renew access. This wallet is read only.',
                      )}
                    </p>
                  )}
                {owner && !state.faucetClaimed && (
                  <button
                    className="hx-primary"
                    onClick={() =>
                      start({
                        from: state.owner,
                        wallet: state.wallet,
                        action: 'faucet',
                        expectedNonce: state.nonce,
                      })
                    }
                  >
                    {t('领取测试 pxUSDC', 'Claim test pxUSDC')}
                  </button>
                )}
                {fallback}
              </>
            )}
            {local?.failed && (
              <div className="hx-alert" role="alert">
                {t(
                  '本地记录不可用。为防止重复发送，已停止交易。',
                  'Local activity unavailable. Submissions disabled to avoid duplicates.',
                )}
              </div>
            )}
            <div className="hx-row-links">
              {!blocked && <GasLink en={en} />}
              {(address !== example.wallet || slug !== example.series) && (
                <button
                  className={blocked && !address ? 'hx-primary' : 'vx-textlink'}
                  onClick={() => changeUrl(example)}
                >
                  {blocked
                    ? t('查看示例钱包', 'View example wallet')
                    : t('查看演练钱包', 'Inspect test wallet')}{' '}
                  <ChevronRight size={14} />
                </button>
              )}
              {initial && !found && (
                <button className="vx-textlink" onClick={() => changeUrl({ wallet: null })}>
                  {t('清除查看地址', 'Clear address')} <ChevronRight size={14} />
                </button>
              )}
            </div>
            {blocked && <WalletPaused en={en} />}
          </section>
          {controls && (
            <>
              <Holdings {...controls} from={from} />
              {from && <Trades {...controls} from={from} key={from + state.nonce + state.wallet} />}
              {owner && <PolicyForm key={state.wallet + state.nonce} {...controls} />}
            </>
          )}
        </div>
        <aside className="hx-stack">
          {controls && <Management {...controls} key={state.wallet + state.nonce} />}
          {local && signer && (
            <WalletHistory
              key={signer + ':' + (local.rows.find(delegateUnresolved)?.id ?? '')}
              en={en}
              rows={local.rows}
              slug={slug}
              now={now}
              change={change}
            />
          )}
          <section className="vx-card hx-card hx-explain">
            <h2>
              <KeyRound size={17} />
              {blocked
                ? t('查询前须知', 'Before you look up a wallet')
                : t('密钥与权限', 'Keys and permissions')}
            </h2>
            <p>
              {blocked
                ? t(
                    '查询地址会显示在网址中。请只填写公开合约地址，不要输入私钥、助记词或签名。',
                    'The address appears in the URL. Use only public contract addresses. Never enter a private key, recovery phrase or signature.',
                  )
                : t(
                    '使用两个独立的测试账户。保留所有者私钥，只向代理提供专用的签名环境。请勿在网站或对话中粘贴密钥。',
                    'Use separate test accounts. Keep the owner key offline and isolate the agent signer. Never paste keys into the site or chat.',
                  )}
            </p>
            <p>
              {t(
                '撤销后代理不能继续交易，所有者仍可卖出或领取。测试网可能重置，代币无货币价值。',
                'After revocation the owner can still sell or claim. Test tokens have no monetary value. The network can reset.',
              )}
            </p>
            <a
              href={
                blocked ? navigate(en) + 'status/?series=' + slug : navigate(en, true) + '#wallet-sdk'
              }
              className="vx-textlink"
            >
              {blocked
                ? t('查看本系列结算状态', 'View series settlements')
                : t('接入授权钱包 SDK', 'Agent wallet SDK')}{' '}
              <ArrowUpRight size={14} />
            </a>
          </section>
        </aside>
      </div>
      {dialog}
    </>
  )
}
export function AgentWallet({ en }: { en: boolean }) {
  const params = useHubParams()
  const series = seriesBySlug(params.get('series') ?? 'v3')
  const initial = addr(params.get('wallet') ?? '')
  const { session } = useWallet()
  if (
    !series ||
    params.getAll('series').length > 1 ||
    params.getAll('wallet').length > 1 ||
    (params.has('wallet') && !initial)
  )
    return <BadQuery en={en} route="delegate" />
  return <Workspace key={series.slug + session?.address} series={series} en={en} initial={initial} />
}
