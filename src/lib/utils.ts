import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { type Lang, type Market, type Side, UNIT, DAY, quote } from '@domain/model'
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
export const base = process.env.NEXT_PUBLIC_BASE_PATH || ''
export function picture(image: string) {
  return image.startsWith('data:') ? image : base + '/markets/' + image
}
export function number(n: number, digits = 2, min = 0) {
  return n.toLocaleString('en-US', { minimumFractionDigits: min, maximumFractionDigits: digits })
}
export function cash(micro: number, digits = 2) {
  return number(micro / UNIT, digits, digits)
}
export function sign(value: number) {
  return value > 0 ? '+' : ''
}
export function volume(n: number, l: Lang) {
  if (l === 'zh' && n >= 10000) return number(n / 1e4, 1) + '万'
  return n >= 1e6 ? number(n / 1e6, 2) + 'M' : n >= 1e3 ? number(n / 1e3, 1) + 'K' : number(n, 0)
}
export function date(time: number, l: Lang, full = false, year = false) {
  return new Intl.DateTimeFormat(l === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric',
    ...(year ? { year: 'numeric' } : {}),
    ...(full ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}),
  }).format(time)
}
export function marketPath(m: Market, opt = 0, side: Side = 'YES', sell = false) {
  return (
    '/market/?id=' +
    encodeURIComponent(m.id) +
    '&option=' +
    opt +
    '&side=' +
    side +
    (sell ? '&sell=1' : '')
  )
}
export function change(m: Market, now: number, i = 0) {
  return quote(m, i, now) - quote(m, i, now - DAY)
}
export function asLocal(date: number) {
  const d = new Date(date)
  return new Date(date - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
