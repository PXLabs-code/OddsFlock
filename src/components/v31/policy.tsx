'use client'
import { useState } from 'react'
import { getAddress, isAddress, zeroAddress, parseUnits } from 'viem'
import { ArrowDownToLine, KeyRound, ShieldCheck, ShieldOff } from 'lucide-react'
import type { DelegateState } from '../../../packages/agent-client/delegate'
import type { MarketSeries } from '@/v31/series/registry'
import { language } from '../agents/common'
import { usd, utc, px } from '../v3/format'
import { PolicyLines, type Execute } from './delegate-checkout'

export function readAmount(field: string) {
  if (!/^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/.test(field)) return
  const n = parseUnits(field, 6)
  return n > 0n ? n : undefined
}
function bps(s: string) {
  if (!/^(0|[1-9]\d?|100)(?:\.\d{1,2})?$/.test(s)) return
  const v = Number(parseUnits(s, 2))
  return v <= 10000 ? v : undefined
}
type Props = { en: boolean; state: DelegateState; series: MarketSeries; execute: Execute; now: number }
const defaults = { budget: '100', daily: '25', per: '10', risk: '25', max: '65', min: '30', slip: '1' }
export function PolicyForm({ en, state, series, execute, now }: Props) {
  const t = language(en)
  const p = state.policy
  const [agent, edit] = useState(p?.agent ?? ('' as string))
  const [hours, duration] = useState(1)
  const [yes, permitYes] = useState<number[]>(p?.yesIds ?? [])
  const [no, permitNo] = useState<number[]>(p?.noIds ?? [])
  const [error, warn] = useState('')
  const [fields, values] = useState(() =>
    p
      ? {
          budget: px(p.budgetMicro).replaceAll(',', ''),
          daily: px(p.dailyMicro).replaceAll(',', ''),
          per: px(p.perTradeMicro).replaceAll(',', ''),
          risk: px(p.maxRiskMicro).replaceAll(',', ''),
          max: String(p.maxBuyBps / 100),
          min: String(p.minSellBps / 100),
          slip: String(p.maxSlippageBps / 100),
        }
      : defaults,
  )
  const labels: Record<keyof typeof defaults, string> = {
    budget: t('累计买入上限', 'Total buy cap'),
    daily: t('每日买入上限 · UTC', 'Daily buy cap · UTC'),
    per: t('单笔金额上限', 'Per-trade cap'),
    risk: t('风险上限', 'Risk ceiling'),
    max: t('最高买价', 'Max buy price'),
    min: t('最低卖价', 'Min sell price'),
    slip: t('最大滑点', 'Max slippage'),
  }
  const toggle = (ids: number[], id: number) =>
    ids.includes(id) ? ids.filter((v) => v !== id) : [...ids, id].sort((a, b) => a - b)
  function prepare() {
    warn('')
    if (
      !isAddress(agent) ||
      [state.wallet, state.owner, series.net.address, series.net.oracle, zeroAddress].includes(
        getAddress(agent),
      )
    )
      return warn(
        t(
          '请输入不同于所有者和合约的独立代理地址。',
          'Enter a separate agent address, distinct from owner and contracts.',
        ),
      )
    if (!yes.length && !no.length)
      return warn(t('请至少选择一个市场方向。', 'Choose at least one market side.'))
    const budget = readAmount(fields.budget),
      daily = readAmount(fields.daily),
      per = readAmount(fields.per),
      risk = readAmount(fields.risk)
    if (!budget || !daily || !per || !risk)
      return warn(t('金额须大于零，最多 6 位小数。', 'Amounts must be positive, up to six decimals.'))
    if (
      budget < BigInt(state.spentMicro) ||
      daily < BigInt(state.dailySpentMicro) ||
      risk < BigInt(state.riskMicro)
    )
      return warn(
        t(
          '额度低于已使用的金额，请先核对当前支出和风险。',
          'An allowance is below current spending or risk. Check existing usage.',
        ),
      )
    const maxBuyBps = bps(fields.max),
      minSellBps = bps(fields.min),
      maxSlippageBps = bps(fields.slip)
    if (!maxBuyBps || !minSellBps || maxSlippageBps === undefined)
      return warn(
        t(
          '价格范围为 0.01% 至 100%，滑点可为 0。',
          'Use prices from 0.01% to 100%. Slippage can be zero.',
        ),
      )
    execute({
      from: state.owner,
      action: 'configure',
      wallet: state.wallet,
      expectedNonce: state.nonce,
      policy: {
        agent: getAddress(agent),
        expiresAt: now + hours * 3600,
        yesIds: yes,
        noIds: no,
        budgetMicro: String(budget),
        dailyMicro: String(daily),
        perTradeMicro: String(per),
        maxRiskMicro: String(risk),
        maxBuyBps,
        minSellBps,
        maxSlippageBps,
      },
    })
  }
  return (
    <section className="vx-card hx-card hx-explain">
      <h2>
        <ShieldCheck size={18} />
        {p ? t('修改交易权限', 'Edit trading policy') : t('设置交易权限', 'Set trading policy')}
      </h2>
      <p>
        {t(
          '自托管的独立代理地址可直接交易。请勿在此处输入私钥。',
          'Your separate agent address can trade within this policy. Never enter a private key.',
        )}
      </p>
      <div className="hx-form">
        <label className="hx-field">
          {t('代理地址', 'Agent address')}
          <input
            aria-invalid={!!agent && !isAddress(agent)}
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            value={agent}
            onChange={(e) => edit(e.target.value.trim())}
          />
        </label>
        <fieldset className="hx-scope">
          <legend>{t('允许的市场与方向', 'Allowed markets and sides')}</legend>
          <div className="hx-between">
            <span>
              {yes.length + no.length} {t('项已选', 'selected')}
            </span>
            <button
              className="vx-textlink"
              onClick={() => {
                permitYes([])
                permitNo([])
              }}
            >
              {t('清空', 'Clear')}
            </button>
          </div>
          <div className="hx-policies">
            {series.catalogue.map(({ asset, targetE8, closesAt }, i) => {
              const id = i + 1
              const position = state.positions.find((x) => x.marketId === id)
              if (
                closesAt <= now &&
                !yes.includes(id) &&
                !no.includes(id) &&
                (!position || position.claimed || (position.yes === '0' && position.no === '0'))
              )
                return null
              return (
                <div key={id} className="hx-policy-market">
                  <span>
                    <b>
                      #{id} {asset} ≥ {usd(targetE8)}
                    </b>
                    <small>{utc(closesAt)} UTC</small>
                  </span>
                  <label>
                    <input
                      type="checkbox"
                      checked={yes.includes(id)}
                      onChange={() => permitYes(toggle(yes, id))}
                      aria-label={'#' + id + ' YES'}
                    />
                    YES
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={no.includes(id)}
                      onChange={() => permitNo(toggle(no, id))}
                      aria-label={'#' + id + ' NO'}
                    />
                    NO
                  </label>
                </div>
              )
            })}
            {!series.catalogue.some((m) => m.closesAt > now) && (
              <p>{t('暂无开放市场。', 'No open markets.')}</p>
            )}
          </div>
        </fieldset>
        <div className="hx-pair">
          {(Object.keys(labels) as (keyof typeof defaults)[]).map((k) => (
            <label className="hx-field" key={k}>
              {labels[k]}
              <span className="hx-num-input">
                <input
                  aria-label={labels[k]}
                  inputMode="decimal"
                  value={fields[k]}
                  onChange={(e) => values({ ...fields, [k]: e.target.value })}
                />
                <span>{['max', 'min', 'slip'].includes(k) ? '%' : 'pxUSDC'}</span>
              </span>
            </label>
          ))}
          <label className="hx-field">
            {t('有效期', 'Duration')}
            <select value={hours} onChange={(e) => duration(Number(e.target.value))}>
              {[1, 6, 24, 72, 168].map((h) => (
                <option value={h} key={h}>
                  {h}
                  {t(' 小时', ' h')}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <p>
        {t(
          '风险为持仓成本与累计已实现亏损之和。收益不抵扣亏损，换钥、撤销和重新授权不清零。',
          'Risk is open cost plus realized losses. Gains do not reduce losses. Rotation, revocation and renewal preserve usage.',
        )}
      </p>
      {error && (
        <div className="hx-alert" role="alert">
          {error}
        </div>
      )}
      <button className="hx-primary" disabled={!now} onClick={prepare}>
        {t('复核授权', 'Review policy')}
      </button>
    </section>
  )
}
export function Management({ en, state, execute, owner, series, now }: Props & { owner: boolean }) {
  const t = language(en)
  const [agent, edit] = useState('')
  const [amount, change] = useState('')
  const value = readAmount(amount)
  const base = { from: state.owner, wallet: state.wallet, expectedNonce: state.nonce }
  const other =
    isAddress(agent) &&
    ![
      zeroAddress,
      state.owner,
      state.wallet,
      state.markets,
      series.net.oracle,
      state.policy?.agent,
    ].includes(getAddress(agent))
  return (
    <>
      {state.policy && (
        <section className="vx-card hx-card hx-explain">
          <h2>
            <KeyRound size={17} />
            {t('链上授权', 'On-chain policy')}
          </h2>
          <dl className="hx-facts">
            <PolicyLines p={state.policy} en={en} />
          </dl>
          {owner && (
            <>
              {state.active && state.policy.expiresAt > now && (
                <>
                  <label className="hx-field">
                    {t('替换代理地址', 'Replacement agent')}
                    <input
                      aria-invalid={!!agent && !isAddress(agent)}
                      value={agent}
                      onChange={(e) => edit(e.target.value.trim())}
                      placeholder="0x…"
                      autoComplete="off"
                    />
                  </label>
                  <button
                    className="hx-button"
                    disabled={!other}
                    onClick={() => execute({ ...base, action: 'rotate', agent: getAddress(agent) })}
                  >
                    {t('复核换钥', 'Review rotation')}
                  </button>
                </>
              )}
              <button className="hx-danger" onClick={() => execute({ ...base, action: 'revoke' })}>
                <ShieldOff size={16} />
                {t('撤销代理', 'Revoke agent')}
              </button>
            </>
          )}
        </section>
      )}
      {owner && (
        <section className="vx-card hx-card hx-explain">
          <h2>
            <ArrowDownToLine size={17} />
            {t('转回所有者', 'Return to owner')}
          </h2>
          <p>{t('只能转回当前合约的所有者。', 'Only the contract owner can receive these tokens.')}</p>
          <label className="hx-field">
            {t('金额', 'Amount')} · pxUSDC
            <div className="hx-num-input">
              <input
                inputMode="decimal"
                value={amount}
                onChange={(e) => change(e.target.value)}
                placeholder="0.00"
              />
              <button type="button" onClick={() => change(px(state.balanceMicro).replaceAll(',', ''))}>
                {t('全部', 'Max')}
              </button>
            </div>
          </label>
          <button
            className="hx-button"
            disabled={!value || value > BigInt(state.balanceMicro)}
            onClick={() => execute({ ...base, action: 'withdraw', amountMicro: String(value) })}
          >
            {t('复核转回', 'Review return')}
          </button>
        </section>
      )}
    </>
  )
}
