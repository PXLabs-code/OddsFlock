import type { Viewer } from '../types'
import { looksSensitive, validPublicText } from '../public-text'

export class RegistryError extends Error {
  constructor(
    readonly code: string,
    readonly status = 409,
  ) {
    super(code)
  }
}

export function requireRegistry(
  condition: unknown,
  code = 'INVALID_INPUT',
  status = code === 'INVALID_INPUT' ? 400 : 409,
): asserts condition {
  if (!condition) throw new RegistryError(code, status)
}

export function isViewer(value: unknown): value is Viewer {
  return value === 'demo-a' || value === 'demo-b'
}

export function registryText(value: unknown, min: number, max: number) {
  requireRegistry(typeof value === 'string')
  requireRegistry(!looksSensitive(value), 'PRIVATE_INPUT', 400)
  requireRegistry(validPublicText(value, min, max))
  return value.normalize('NFC').trim()
}

export function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value)
}

export function revision(value: unknown, min = 1): number {
  requireRegistry(typeof value === 'number' && Number.isSafeInteger(value) && value >= min)
  return value
}

export function oneOf<const T extends readonly string[]>(value: unknown, allowed: T): T[number] {
  requireRegistry(typeof value === 'string' && allowed.includes(value))
  return value as T[number]
}

export function fieldsOf(cmd: Record<string, unknown>, ...keys: string[]) {
  requireRegistry(Object.keys(cmd).length === keys.length && keys.every((k) => Object.hasOwn(cmd, k)))
}
