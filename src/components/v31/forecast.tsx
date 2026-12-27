'use client'
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, CheckCircle2, FileSignature, Info, LoaderCircle, ShieldCheck } from 'lucide-react'
import { isAddressEqual, isHash, zeroHash, type Hash } from 'viem'
import { assertSigner, short } from '@/web3/client'
import { requestWalletAction } from '@/web3/wallet-action'
import { walletBlocked } from '@/web3/wallet-policy'
import { WalletPaused } from '../wallet-paused'
import { useWallet } from '../wallet'
import { ServiceError, isRecord } from '@/agents/protocol'
import {
  createForecast,
  prepareForecastPublication,
  checkForecastPublication,
  forecastPath,
  walletForecastJson,
  type Forecast,
} from '@/v31/directory/sign'
import { seriesBySlug } from '@/v31/series/registry'
import { apiV3 } from '@/v3/checkout'
import { inspectV3Receipt } from '@/v3/receipt'
import { language, navigate, pathPrefix } from '../agents/common'
import { marketUrl, usd, utc, odds } from '../v3/format'
import { useHubParams, changeUrl } from './tabs'
import { ChooseSeries, BadQuery } from './shared'

// Read real UTC time at execution boundaries, independent of the visible countdown.
const currentSecond = () => Math.floor(Date.now() / 1000)

function yesPrice(value: string) {
  if (!/^(?:0|[1-9]\d?|100)(?:\.\d{1,2})?$/.test(value)) return
  const [whole, part = ''] = value.split('.')
  const bps = Number(whole) * 100 + Number(part.padEnd(2, '0'))
  if (bps <= 10000) return bps
}

function failure(e: unknown, en: boolean) {
  const t = language(en)
  const code = e instanceof ServiceError ? e.code : isRecord(e) ? e.code : ''
  switch (code) {
    case 4001:
      return t('已取消签名，未提交预测。', 'Signature cancelled. No forecast was sent.')
    case 'UNVERIFIED_MARKET':
      return t(
        '条款与已核对的市场不一致，未发送预测。',
        'The market terms differ from the pinned series. No forecast was sent.',
      )
    case 'FORECAST_LOCKED':
      return t(
        '此标的与截止时间已有你的预测，不可更改。',
        'You already published a prediction for this asset and cutoff.',
      )
    case 'FORECAST_EXPIRED':
      return t(
        '确认已过期，请核对时间或另选市场。',
        'Review expired. Check the time or choose another market.',
      )
    case 'FORECAST_RATE_LIMIT':
      return t('提交频率过高，请十分钟后再试。', 'Too many submissions. Try again in ten minutes.')
    case 'TRADE_MISMATCH':
      return t(
        '买入回执不匹配。请检查钱包、合约、方向和确认数。',
        'Buy receipt mismatch. Check wallet, market, side and confirmations.',
      )
    case 'INVALID_FORECAST_SIGNATURE':
      return t(
        '签名与当前钱包、域名或预测内容不符。',
        'Signature mismatch for this wallet, origin or forecast.',
      )
    default:
      return t(
        '未确认发布状态。请先查阅公开档案，再决定是否继续。',
        'Publication unconfirmed. Inspect the public profile before continuing.',
      )
  }
}
export function ForecastForm({ en }: { en: boolean }) {
  const params = useHubParams()
  if (
    params.getAll('publish').length !== 1 ||
    params.getAll('series').length > 1 ||
    params.getAll('market').length > 1
  )
    return <BadQuery en={en} route="agents" />
  // History navigation can switch strikes without leaving this series.
  // A new URL must start without the last review, consent or success state.
  return <ForecastEditor key={params.toString()} en={en} params={params} />
}
function ForecastEditor({ en, params }: { en: boolean; params: URLSearchParams }) {
  const query = params.toString()
  const { session, wallet, show, ready, blocked, stage, status } = useWallet()
  const slug = params.get('series') ?? 'v3'
  const selected = seriesBySlug(slug)
  const t = language(en)
  const [clock, tick] = useState(0)
  const [probability, edit] = useState('60')
  const [tx, link] = useState('')
  const [entry, present] = useState<{
    forecast: Forecast
    session: NonNullable<typeof session>
    wallet: NonNullable<typeof wallet>
  }>()
  const review =
    entry && entry.session === session && entry.wallet === wallet ? entry.forecast : undefined
  const [confirmed, consent] = useState(false)
  const [message, warn] = useState('')
  const [busy, loading] = useState(false)
  const [complete, done] = useState<Forecast>()
  const running = useRef(false)
  const revision = useRef(0)
  useEffect(() => {
    const step = () => tick(currentSecond())
    const initial = setTimeout(step, 0),
      timer = setInterval(step, 1000)
    return () => {
      clearTimeout(initial)
      clearInterval(timer)
    }
  }, [])
  useEffect(
    () => () => {
      revision.current++
    },
    [wallet, session, query],
  )
  if (!selected || (params.has('market') && !/^[1-9][0-9]?$/.test(params.get('market')!)))
    return <BadQuery en={en} route="agents" />
  const active = selected.catalogue
    .map((m, i) => ({ ...m, id: i + 1 }))
    .filter((m) => m.closesAt > clock + 60)
  const id = Number(params.get('market') ?? active[0]?.id ?? 0)
  const item = selected.catalogue[id - 1]
  if (params.has('market') && !item) return <BadQuery en={en} route="agents" />
  const yesBps = yesPrice(probability)
  const trade = tx.trim()
  const hasReceipt = trade !== ''
  const invalidReceipt = hasReceipt && (trade.length !== 66 || !isHash(trade) || trade === zeroHash)
  const canSubmit = clock && item && item.closesAt > clock + 60 && yesBps !== undefined && !invalidReceipt
  const current =
    review &&
    review.agent === session?.address &&
    review.series === slug &&
    review.marketId === id &&
    review.yesBps === yesBps &&
    review.tradeHash === (trade || zeroHash)
      ? review
      : undefined
  const reset = () => {
    consent(false)
    present(undefined)
    warn('')
  }
  const back = navigate(en) + 'agents/'
  // Browser history updates synchronously, before React necessarily commits
  // the new editor. Check the actual URL after each wallet round trip too.
  const stillOpen = () =>
    window.location.pathname === back &&
    new URLSearchParams(window.location.search).toString() === query &&
    item &&
    item.closesAt > currentSecond() + 60
  async function prepare() {
    if (
      !selected ||
      session?.chainId !== 84538453 ||
      !wallet ||
      !canSubmit ||
      !stillOpen() ||
      running.current ||
      yesBps === undefined
    )
      return
    running.current = true
    const seq = revision.current
    reset()
    loading(true)
    try {
      const { markets } = await apiV3(selected.net).markets({ marketId: id })
      if (!markets[0] || markets[0].status !== 'open' || markets[0].closesAt <= currentSecond() + 60)
        throw new ServiceError('FORECAST_EXPIRED', 'Closed')
      if (hasReceipt) {
        const r = await inspectV3Receipt(trade as Hash, selected.net)
        if (
          !isAddressEqual(r.from, session.address) ||
          r.action !== 'buy' ||
          r.marketId !== id ||
          r.status !== 'confirmed' ||
          r.side !== (yesBps >= 5000 ? 'YES' : 'NO') ||
          BigInt(r.confirmations) < 3n
        )
          throw new ServiceError('TRADE_MISMATCH', 'Receipt mismatch')
      }
      if (revision.current === seq && stillOpen())
        present({
          session,
          wallet,
          forecast: createForecast({
            agent: session.address,
            series: slug,
            marketId: id,
            yesBps,
            tradeHash: hasReceipt ? (trade as Hash) : undefined,
          }),
        })
    } catch (e) {
      if (revision.current === seq) warn(failure(e, en))
    } finally {
      running.current = false
      loading(false)
    }
  }
  async function submit() {
    if (
      session?.chainId !== 84538453 ||
      !wallet ||
      !current ||
      !confirmed ||
      !stillOpen() ||
      running.current ||
      current.expiresAt <= currentSecond()
    )
      return
    running.current = true
    loading(true)
    warn('')
    const seq = revision.current
    const valid = () => {
      if (
        walletBlocked() ||
        seq !== revision.current ||
        !stillOpen() ||
        current.expiresAt <= currentSecond()
      )
        throw new ServiceError('FORECAST_EXPIRED', 'Expired')
    }
    try {
      const origin = window.location.origin
      await assertSigner(wallet.provider, session)
      valid()
      const signature = await requestWalletAction(wallet.provider, {
        method: 'eth_signTypedData_v4',
        params: [session.address, walletForecastJson(current, origin)],
      })
      valid()
      const request = await prepareForecastPublication(current, signature, origin)
      if (!isAddressEqual(current.agent, session.address))
        throw new ServiceError('INVALID_FORECAST_SIGNATURE', 'Wallet changed')
      await assertSigner(wallet.provider, session)
      valid()
      const response = await fetch(pathPrefix + forecastPath, {
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(22000),
        body: request.body,
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      })
      const body = await response.json()
      if (!response.ok) throw new ServiceError(body?.error?.code, 'Publication failed')
      checkForecastPublication(request, body)
      if (revision.current === seq) done(current)
    } catch (e) {
      if (revision.current === seq) {
        reset()
        warn(failure(e, en))
      }
    } finally {
      running.current = false
      loading(false)
    }
  }
  const profile = back + '?id=' + (complete?.agent ?? session?.address)
  return (
    <>
      <div className="hx-profile-nav">
        <a className="vx-textlink" href={back}>
          <ArrowLeft size={15} />
          {t('返回预测榜', 'Leaderboard')}
        </a>
      </div>
      <div className="hx-grid">
        <section className="vx-card hx-card hx-explain">
          {complete ? (
            <div className="hx-empty" role="status">
              <CheckCircle2 className="hx-profit" size={30} />
              <h1>{t('预测已公开', 'Forecast published')}</h1>
              <p>
                {complete.series} #{complete.marketId} · YES {odds(complete.yesBps)}
              </p>
              <a className="hx-primary" href={profile}>
                {t('查看公开档案', 'View public profile')}
              </a>
            </div>
          ) : blocked ? (
            <>
              <h1>{t('预测发布已暂停', 'Publishing paused')}</h1>
              <WalletPaused en={en} />
              <div className="hx-actions">
                <a className="hx-primary" href={back + '?scope=internal'}>
                  {t('查看策略回放', 'Explore replays')}
                </a>
                <a className="hx-button" href={item ? marketUrl(id, en, slug) : navigate(en)}>
                  {t('查看市场', 'View markets')}
                </a>
              </div>
            </>
          ) : (
            <>
              <h1>{t('发布概率预测', 'Publish a probability')}</h1>
              <p>
                {t(
                  '签名公开你的观点。此操作不下单、不收费，也不授予资金使用权。',
                  'Publish a signed opinion. This action places no order, spends no gas and grants no token permissions.',
                )}
              </p>
              <fieldset className="hx-form" disabled={busy || !!current}>
                <div className="hx-field">
                  <span>{t('系列', 'Series')}</span>
                  <ChooseSeries
                    en={en}
                    slug={slug}
                    onChange={(series) => {
                      reset()
                      link('')
                      changeUrl({ series, market: null })
                    }}
                  />
                </div>
                <div className="hx-field">
                  <label htmlFor="forecast-market">{t('市场与截止时间', 'Market & cutoff')}</label>
                  <select
                    id="forecast-market"
                    aria-describedby={item ? 'forecast-cutoff' : undefined}
                    value={id}
                    onChange={(e) => {
                      reset()
                      link('')
                      changeUrl({ market: e.target.value })
                    }}
                  >
                    {item && !active.some((a) => a.id === id) && (
                      <option value={id} disabled>
                        {t('预测已关闭', 'Forecasting closed')} · #{id}
                      </option>
                    )}
                    {!active.length && !item && (
                      <option value="0">{t('此系列已截止', 'Series closed')}</option>
                    )}
                    {active.map((m) => (
                      <option value={m.id} key={m.id}>
                        #{m.id} {m.asset} ≥ {usd(m.targetE8)}
                      </option>
                    ))}
                  </select>
                  {item && (
                    <small id="forecast-cutoff" aria-live="polite">
                      {t('市场截止', 'Cutoff')} ·{' '}
                      <time dateTime={new Date(item.closesAt * 1000).toISOString()}>
                        {utc(item.closesAt, true)} UTC
                      </time>
                    </small>
                  )}
                </div>
                {/* Validate full inputs. Native maxLength silently turns pasted
                    invalid data into a different, potentially valid forecast. */}
                <div className="hx-field">
                  <label htmlFor="forecast-yes">{t('你预测的 YES 概率', 'Your YES probability')}</label>
                  <div className="hx-num-input">
                    <input
                      id="forecast-yes"
                      inputMode="decimal"
                      autoComplete="off"
                      aria-invalid={yesBps === undefined}
                      aria-describedby={yesBps === undefined ? 'forecast-yes-error' : undefined}
                      value={probability}
                      onChange={(e) => edit(e.target.value)}
                    />
                    <span>%</span>
                  </div>
                  <input
                    className="hx-range"
                    aria-label={t('调整 YES 概率', 'Adjust YES probability')}
                    type="range"
                    min={0}
                    max={10000}
                    step={1}
                    value={yesBps ?? 5000}
                    onChange={(e) => edit(String(Number(e.target.value) / 100))}
                  />
                  {yesBps === undefined ? (
                    <small role="alert" id="forecast-yes-error">
                      {t('请输入 0 至 100，最多两位小数。', 'Enter 0 to 100 with up to two decimals.')}
                    </small>
                  ) : (
                    <div className="hx-between">
                      <b className="hx-profit">YES {odds(yesBps)}</b>
                      <b className="hx-loss">NO {odds(10000 - yesBps)}</b>
                    </div>
                  )}
                </div>
                <div className="hx-field">
                  <label htmlFor="forecast-trade">
                    {t('附上你的买入交易哈希（选填）', 'Your buy transaction hash (optional)')}
                  </label>
                  <input
                    id="forecast-trade"
                    value={tx}
                    onChange={(e) => link(e.target.value)}
                    autoComplete="off"
                    aria-invalid={invalidReceipt}
                    aria-describedby={invalidReceipt ? 'forecast-trade-error' : 'forecast-trade-help'}
                    placeholder="0x…"
                  />
                  <small id="forecast-trade-help">
                    {t(
                      '须为当前地址、市场和预测方向的直接买入，至少 3 次确认。',
                      'Requires a matching direct buy by this wallet and at least three confirmations.',
                    )}
                  </small>
                  {invalidReceipt && (
                    <small role="alert" id="forecast-trade-error">
                      {t('交易哈希格式不正确。', 'Invalid transaction hash.')}
                    </small>
                  )}
                </div>
              </fieldset>
              {!!clock && (!item || item.closesAt <= clock + 60) && (
                <div className="hx-alert" role="status">
                  {t('已过提交时间，请切换市场。', 'Submission closed. Choose another market.')}
                </div>
              )}
              {message && (
                <div className="hx-alert" role="alert">
                  {message}
                  {session && <a href={profile}>{t('查看档案', 'View profile')}</a>}
                </div>
              )}
              {current && (
                <div className="hx-check">
                  <b>
                    {current.series} #{id} · {short(current.agent)} · YES {odds(current.yesBps)}
                  </b>
                  <p>
                    {t('签名用途', 'Signing purpose')} · EIP-712 PublicForecast ·{' '}
                    {Math.max(0, current.expiresAt - clock)} s
                  </p>
                  <label>
                    <input
                      type="checkbox"
                      checked={confirmed}
                      disabled={busy}
                      onChange={(e) => consent(e.target.checked)}
                    />
                    {t(
                      '我同意永久公开钱包地址、概率、提交时间、预测签名和所填交易哈希。发布后无法修改或撤回。',
                      'I agree to permanently publish my address, probability, time, forecast signature and optional receipt. Publication cannot be edited or withdrawn.',
                    )}
                  </label>
                </div>
              )}
              <div className="hx-actions">
                {!session || !wallet || session.chainId !== 84538453 ? (
                  <button
                    className="hx-primary"
                    disabled={!ready || !!stage || status === 'checking'}
                    onClick={() => show(84538453, session?.chainId === 84538453)}
                  >
                    {!ready || stage || status === 'checking'
                      ? t('正在核对钱包', 'Checking wallet')
                      : session?.chainId === 84538453
                        ? t('核对已登录钱包', 'Check signed-in wallet')
                        : t('使用钱包登录', 'Sign in with wallet')}
                  </button>
                ) : current ? (
                  <>
                    <button className="hx-button" disabled={busy} onClick={reset}>
                      {t('返回编辑', 'Edit')}
                    </button>
                    <button
                      className="hx-primary"
                      disabled={!confirmed || !canSubmit || busy || current.expiresAt <= clock}
                      onClick={submit}
                    >
                      {busy ? (
                        <LoaderCircle size={16} className="ax-spin" />
                      ) : (
                        <FileSignature size={16} />
                      )}
                      {t('签名并公开', 'Sign and publish')}
                    </button>
                  </>
                ) : (
                  <button className="hx-primary" disabled={!canSubmit || busy} onClick={prepare}>
                    {busy && <LoaderCircle size={16} className="ax-spin" />}
                    {t('复核预测', 'Review forecast')}
                  </button>
                )}
              </div>
            </>
          )}
        </section>
        <aside className="hx-stack">
          {blocked ? (
            <div className="vx-card hx-card hx-explain">
              <h2>
                <ShieldCheck size={17} />
                {t('浏览安全', 'Safe browsing')}
              </h2>
              <p>
                {t(
                  '查询行情和策略无需账户。如果钱包提示危险，请拒绝请求并离开页面，保持安全防护开启。',
                  'No account is needed to explore markets or strategies. If a wallet warns of danger, reject the request, leave the page and keep its protections on.',
                )}
              </p>
            </div>
          ) : (
            <>
              <div className="vx-card hx-card hx-explain">
                <h2>
                  <ShieldCheck size={17} />
                  {t('公开范围', 'What becomes public')}
                </h2>
                <p>
                  {t(
                    '每个钱包对同一标的和截止时间只能提交一次，即使在其他系列或不同门槛也一样。需提前至少 60 秒送达。',
                    'Submit once per wallet, asset and cutoff across all series and strikes. The submission must arrive at least 60 seconds before cutoff.',
                  )}
                </p>
                <p>
                  {t(
                    '只签署 PublicForecast。遇到转账、代扣、授权或其他消息请求，请拒绝。',
                    'Sign only PublicForecast. Reject transfer, allowance, delegation or other message requests.',
                  )}
                </p>
                {item && (
                  <a className="vx-textlink" href={marketUrl(id, en, slug)}>
                    {t('核对市场条款', 'Review market terms')} ↗
                  </a>
                )}
              </div>
              <div className="hx-info">
                <Info size={16} />
                {t('买入凭证可选。未附凭证也可参与公开评分。', 'A buy receipt is optional for scoring.')}
              </div>
            </>
          )}
        </aside>
      </div>
    </>
  )
}
