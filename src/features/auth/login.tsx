import { useState, useEffect } from 'react'
import { ShieldCheck } from 'lucide-react'
import { Modal } from '@/components/bits'
import type { useCloud } from './use-cloud'

type Cloud = ReturnType<typeof useCloud>
export function Login({ cloud: c }: { cloud: Cloud }) {
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [sentTo, setSentTo] = useState('')
  const [remaining, setRemaining] = useState(0)
  const address = email.trim().toLowerCase()
  const valid = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(address)
  const sent = sentTo !== '' && address === sentTo
  const ready = !!c.profile?.configured && !c.busy && valid
  useEffect(() => {
    if (!remaining) return
    const timer = setTimeout(() => setRemaining(remaining - 1), 1000)
    return () => clearTimeout(timer)
  }, [remaining])
  const send = async () => {
    if (!ready || (sent && remaining)) return
    if (await c.request({ action: 'send', email: address })) {
      setSentTo(address)
      setCode('')
      setRemaining(60)
    }
  }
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
          <form
            className="email-login"
            onSubmit={(e) => {
              e.preventDefault()
              if (!ready) return
              if (code.length === 6) void c.request({ action: 'verify', email: address, code })
              else if (!code) void send()
            }}
          >
            <p>首次验证将自动注册，已有账户直接登录。</p>
            <label>
              邮箱地址
              <input
                className="field"
                aria-label="邮箱地址"
                autoComplete="email"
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
                }}
              />
            </label>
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
            {!c.profile.configured ? (
              <p className="hint">邮件服务尚未配置。</p>
            ) : (
              sent && (
                <small role="status" className="gain">
                  验证码已发送，10 分钟内有效。
                </small>
              )
            )}
            <button className="primary" disabled={!ready || code.length !== 6} type="submit">
              {c.busy ? '处理中…' : '登录 / 注册'}
            </button>
          </form>
        )}
        {c.data && (
          <>
            <b>{c.profile?.email}</b>
            <p>收藏、跟单设置和模拟资产已关联到此邮箱。</p>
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
