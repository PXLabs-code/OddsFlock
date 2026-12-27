'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { pathPrefix } from '../agents/common'
import {
  auditPath,
  evidencePath,
  labPath,
  type FastReport,
  type LabReport,
  type LiveCheck,
} from '@/v32/model'
import { parseLab, parseLive } from '@/v32/validate'

// Count decoded bytes as well as the announced Content-Length. All three
// routes return bounded public read models.
async function readBody(response: Response, limit: number): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw Error('NO_DATA')
  try {
    if (
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      Number(response.headers.get('content-length')) > limit
    )
      throw Error('INVALID_DATA')
    const buffer = new Uint8Array(limit)
    let length = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (length + value.length > limit) throw Error('INVALID_SIZE')
      buffer.set(value, length)
      length += value.length
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)))
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

function waitFor(header: string | null, now: number) {
  const s = header?.trim()
  const t = !s ? NaN : /^\d+$/.test(s) ? now + Number(s) * 1000 : Date.parse(s)
  return Number.isNaN(t) ? now + 10_000 : Math.min(Number.MAX_SAFE_INTEGER, Math.max(now, t))
}

function useRead<T>(
  path: string,
  parse: (raw: unknown) => T,
  auto?: (data: T) => boolean,
  onValidated?: (value: T) => void,
) {
  const [data, setData] = useState<T>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const locked = useRef(0)
  const pending = useRef<AbortController | null>(null)
  const read = useCallback(async () => {
    if (pending.current || Date.now() < locked.current || document.hidden) return
    const job = new AbortController()
    pending.current = job
    setBusy(true)
    const timeout = setTimeout(() => job.abort(), 25_000)
    try {
      const response = await fetch(pathPrefix + path, {
        method: 'GET',
        credentials: 'omit',
        mode: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: job.signal,
        headers: { accept: 'application/json' },
      })
      if (pending.current !== job) return
      if (!response.ok) {
        if (response.headers.has('Retry-After') || [429, 503].includes(response.status))
          locked.current = waitFor(response.headers.get('Retry-After'), Date.now())
        await response.body?.cancel()
        throw Error('UNAVAILABLE')
      }
      const result = parse(await readBody(response, path === auditPath ? 4096 : 96 * 1024))
      if (pending.current === job && !job.signal.aborted) {
        onValidated?.(result)
        setData(result)
        setError(false)
      }
    } catch {
      if (pending.current !== job) return
      setError(true)
      setSeconds(Math.max(0, Math.ceil((locked.current - Date.now()) / 1000)))
    } finally {
      clearTimeout(timeout)
      if (pending.current === job) {
        pending.current = null
        setBusy(false)
      }
    }
  }, [parse, path, onValidated])

  const cooling = seconds > 0
  useEffect(() => {
    if (!cooling) return
    const timer = setInterval(
      () => setSeconds(Math.max(0, Math.ceil((locked.current - Date.now()) / 1000))),
      1000,
    )
    return () => clearInterval(timer)
  }, [cooling])
  useEffect(
    () => () => {
      pending.current?.abort()
      pending.current = null
    },
    [],
  )
  const poll = !!auto && (!data ? !error : auto(data))
  useEffect(() => {
    if (!poll) return
    let active = true
    const start = () => {
      if (active) void read()
    }
    queueMicrotask(start)
    const timer = setInterval(start, 5000)
    document.addEventListener('visibilitychange', start)
    return () => {
      active = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', start)
    }
  }, [read, poll])
  return { data, busy, error, seconds, read, disabled: busy || cooling }
}

export function useLab() {
  return useRead<LabReport>(labPath, parseLab, (report) => report.fast?.status === 'running')
}

// The release evidence and the status snapshot must describe the same
// completed run, even during a rolling deployment or a new local test.
function canonical(report: LabReport) {
  return JSON.stringify(report, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  )
}
function downloadFile(report: LabReport) {
  const file = new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' })
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = 'predictx-v32.json'
  link.hidden = true
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
}
export function useArchive(report?: LabReport) {
  return useRead<LabReport>(
    evidencePath,
    useCallback(
      (raw: unknown) => {
        const evidence = parseLab(raw)
        if (report?.fast?.status !== 'passed' || canonical(report) !== canonical(evidence))
          throw Error('ARCHIVE_CHANGED')
        return evidence
      },
      [report],
    ),
    undefined,
    downloadFile,
  )
}

export function useAudit(fast: FastReport) {
  return useRead<LiveCheck>(
    auditPath,
    useCallback((raw: unknown) => parseLive(raw, fast), [fast]),
  )
}
