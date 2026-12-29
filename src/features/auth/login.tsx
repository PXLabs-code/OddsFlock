import { useState, useEffect } from 'react'
import { ShieldCheck } from 'lucide-react'
import { Modal } from '@/components/bits'
import type { useCloud } from './use-cloud'
import './login.css'

type Cloud = ReturnType<typeof useCloud>
type Mode = 'code' | 'password' | 'recovery'

function SignIn({ cloud: c }: { cloud: Cloud }) {
  const [mode, setMode] = useState<Mode>('code')
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [sentTo, setSentTo] = useState('')
  const [remaining, setRemaining] = useState(0)
  const address = email.trim().toLowerCase()
  const valid = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(address)
  const sent = sentTo !== '' && address === sentTo
  const enabled = c.profile?.passwordEnabled === true
  const byPassword = enabled && mode === 'password'
  const ready = !c.busy && valid && (byPassword || !!c.profile?.configured)
  const switchTo = (next: Mode) => {
    setMode(next)
    setCode('')
    setPassword('')
    c.setLogin(true)
  }
  useEffect(() => {
    if (!remaining) return
    const timer = setTimeout(() => setRemaining(remaining - 1), 1000)
    return () => clearTimeout(timer)
  }, [remaining])
  const send = async () => {
    if (byPassword || !ready || (sent && remaining)) return
    if (await c.request({ action: 'send', email: address })) {
      setSentTo(address)
      setCode('')
      setRemaining(60)
    }
  }
  return (
    <form
      className="email-login"
      method="post"
      onSubmit={(e) => {
        e.preventDefault()
        if (!ready) return
        if (byPassword) {
          if (!password) return
          void c.request({
            action: 'password-login',
            email: address,
            password: password.normalize('NFC'),
          })
          setPassword('')
        } else if (code.length === 6) void c.request({ action: 'verify', email: address, code })
        else if (!code) void send()
      }}
    >
      {enabled && (
        <div className="segments login-modes" role="group" aria-label="登录方式">
          <button
            type="button"
            disabled={c.busy}
            aria-pressed={!byPassword}
            onClick={() => switchTo('code')}
          >
            验证码登录
          </button>
          <button
            type="button"
            disabled={c.busy}
            aria-pressed={byPassword}
            onClick={() => switchTo('password')}
          >
            密码登录
          </button>
        </div>
      )}
      {mode === 'recovery' ? (
        <p role="status">
          用已注册的邮箱验证码登录，5 分钟内在「我的账户」重设密码。首次验证其他未注册的邮箱会创建新账户。
        </p>
      ) : (
        !byPassword && <p>首次验证将自动注册，已有账户直接登录。</p>
      )}
      <label>
        邮箱地址
        <input
          className="field"
          aria-label="邮箱地址"
          autoComplete={byPassword ? 'username' : 'email'}
          autoCapitalize="none"
          spellCheck={false}
          required
          type="email"
          placeholder="请输入邮箱地址"
          maxLength={254}
          disabled={c.busy}
          value={email}
          onChange={(e) => {
            setEmail(e.target.value)
            setCode('')
            setPassword('')
          }}
        />
      </label>
      {byPassword ? (
        <>
          <label>
            密码
            <input
              className="field"
              type="password"
              autoComplete="current-password"
              required
              disabled={c.busy}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <button
            className="link forgot-password"
            type="button"
            disabled={c.busy}
            onClick={() => switchTo('recovery')}
          >
            忘记密码？
          </button>
        </>
      ) : (
        <>
          <div>
            <label htmlFor="email-code">邮箱验证码</label>
            <div className="code-row">
              <input
                id="email-code"
                aria-label="邮箱验证码"
                className="field"
                autoComplete="one-time-code"
                inputMode="numeric"
                placeholder="6 位验证码"
                maxLength={6}
                value={code}
                disabled={c.busy}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              />
              <button
                className="outline"
                type="button"
                onClick={() => void send()}
                disabled={!ready || !!(sent && remaining)}
              >
                {sent ? (remaining ? remaining + ' 秒后重发' : '重新发送') : '发送验证码'}
              </button>
            </div>
          </div>
          {!c.profile?.configured ? (
            <p className="hint">邮件服务尚未配置。{enabled && '已设置密码的账户可用密码登录。'}</p>
          ) : (
            sent && (
              <small role="status" className="gain">
                验证码已发送，10 分钟内有效。
              </small>
            )
          )}
        </>
      )}
      <button
        className="primary"
        disabled={!ready || (byPassword ? !password : code.length !== 6)}
        type="submit"
      >
        {c.busy ? '处理中…' : byPassword ? '登录' : '登录 / 注册'}
      </button>
    </form>
  )
}

function PasswordEditor({ cloud: c, deadline }: { cloud: Cloud; deadline: number }) {
  const [password, setPassword] = useState('')
  const [confirmation, confirm] = useState('')
  // Count Unicode code points. HTML minLength/maxLength count UTF-16 code units.
  const normalized = password.normalize('NFC')
  const length = Array.from(normalized).length
  const valid =
    length >= 15 && length <= 128 && /\S/u.test(normalized) && !/[\p{Cc}\p{Cs}]/u.test(normalized)
  const mismatch = confirmation !== '' && normalized !== confirmation.normalize('NFC')
  const ready = valid && confirmation !== '' && !mismatch && !c.busy
  const label = c.profile?.hasPassword ? '重设密码' : '设置密码'
  return (
    <form
      className="email-login"
      method="post"
      onSubmit={(event) => {
        event.preventDefault()
        if (!ready || !c.profile?.sessionId || Date.now() >= deadline) return
        void c.request({ action: 'password-set', password: normalized, sessionId: c.profile.sessionId })
        setPassword('')
        confirm('')
      }}
    >
      <p>请在验证码登录后 5 分钟内{label}。保存后，其他设备需要重新登录。</p>
      <label>
        新密码
        <input
          type="password"
          className="field"
          required
          autoComplete="new-password"
          aria-describedby="password-rule"
          aria-invalid={!!password && !valid}
          disabled={c.busy}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <small id="password-rule" className={password && !valid ? 'loss' : 'hint'}>
        请输入 15 至 128 个字符，不能全为空白或含控制字符。首尾空格会保留。
      </small>
      <label>
        确认新密码
        <input
          type="password"
          className="field"
          required
          autoComplete="new-password"
          aria-invalid={mismatch}
          aria-describedby={mismatch ? 'password-mismatch' : undefined}
          disabled={c.busy}
          value={confirmation}
          onChange={(e) => confirm(e.target.value)}
        />
      </label>
      {mismatch && (
        <small id="password-mismatch" role="status" className="loss">
          两次输入的密码不一致。
        </small>
      )}
      <button className="primary" type="submit" disabled={!ready}>
        {c.busy ? '处理中…' : label}
      </button>
    </form>
  )
}

function PasswordSettings({ cloud: c }: { cloud: Cloud }) {
  const p = c.profile
  const deadline = p?.setupDeadline ?? 0
  const [expired, expire] = useState(() => Date.now() >= deadline)
  useEffect(() => {
    if (expired) return
    const timer = setTimeout(() => expire(true), Math.max(0, deadline - Date.now()))
    return () => clearTimeout(timer)
  }, [deadline, expired])
  if (p?.managedTest) return <p>此测试账户由管理员维护，不能在此设置密码。</p>
  if (p?.managedTest !== false || typeof p.hasPassword !== 'boolean' || !p.sessionId) return null
  if (expired || !deadline)
    return (
      <p>
        {p.hasPassword ? '已设置密码。' : '尚未设置密码。'}
        {p.configured
          ? '如需更改，请先退出并使用邮箱验证码登录，在 5 分钟内打开「我的账户」。'
          : '设置或重设密码需要邮箱验证码，邮件服务尚未配置。'}
      </p>
    )
  return <PasswordEditor cloud={c} deadline={deadline} />
}

export function Login({ cloud: c }: { cloud: Cloud }) {
  if (c.loginNotice)
    return (
      <div className="login-notice" role="status">
        {c.loginNotice}
      </div>
    )
  return (
    <Modal title={c.data ? '我的账户' : '登录 / 注册'} close={() => c.setLogin(false)}>
      <div className="access-body">
        {!c.hosted && <p>本地离线预览使用本机数据。邮箱登录需要 HTTPS 账户服务。</p>}
        {c.hosted &&
          !c.profile &&
          (c.error ? (
            <button className="outline" onClick={() => void c.request()}>
              重新读取账户
            </button>
          ) : (
            <p>正在读取账户…</p>
          ))}
        {c.profile?.status === 'anonymous' && (
          <SignIn key={String(c.profile.passwordEnabled)} cloud={c} />
        )}
        {c.data && (
          <>
            <b>{c.profile?.email}</b>
            {!c.profile?.managedTest && <p>收藏、跟单设置和模拟资产已关联到此邮箱。</p>}
            {c.profile?.passwordEnabled === true && (
              <PasswordSettings key={c.profile.passwordSetupUntil} cloud={c} />
            )}
            <button
              className="outline"
              disabled={c.busy}
              onClick={() => void c.request({ action: 'logout', sessionId: c.profile?.sessionId })}
            >
              退出登录
            </button>
          </>
        )}
        {c.error && (
          <p role="alert" className="loss">
            {c.error}
          </p>
        )}
        <small className="inline">
          <ShieldCheck size={16} />
          仅使用虚拟资金，无需连接钱包
        </small>
      </div>
    </Modal>
  )
}
