import { apply, register, view } from '@domain/engine'
import { seed } from '@domain/seed'
import type { Actor, Command, State } from '@domain/model'

const key = 'predictx.user.v1'
type Account = { id: string; name: string; email: string; salt: string; hash: string }
let opened: Promise<IDBDatabase> | undefined
function db() {
  if (!opened)
    opened = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('predictx-v1', 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('exchange')
        req.result.createObjectStore('accounts', { keyPath: 'email' })
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => {
        opened = undefined
        reject(new Error('storage'))
      }
    })
  return opened
}
function account(email: string, database: IDBDatabase) {
  return new Promise<Account | undefined>((resolve, reject) => {
    const req = database.transaction('accounts').objectStore('accounts').get(email)
    req.onerror = () => reject(new Error('storage'))
    req.onsuccess = () => resolve(req.result)
  })
}
async function digest(password: string, salt: string) {
  const bytes = new TextEncoder()
  const k = await crypto.subtle.importKey('raw', bytes.encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: bytes.encode(salt), iterations: 600000 },
    k,
    256,
  )
  return btoa(String.fromCharCode(...new Uint8Array(bits)))
}
export async function localAuth(email: string, password: string, name?: string) {
  const database = await db(),
    found = await account(email, database)
  if (name !== undefined) {
    if (found) throw new Error('exists')
    const id = crypto.randomUUID(),
      salt = crypto.randomUUID(),
      hash = await digest(password, salt)
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction('accounts', 'readwrite')
      tx.objectStore('accounts').add({ email, id, name, hash, salt })
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(new Error(tx.error?.name === 'ConstraintError' ? 'exists' : 'storage'))
    })
  } else if (!found || found.hash !== (await digest(password, found.salt))) throw new Error('login')
  localStorage.setItem(key, email)
}
export function localOut() {
  localStorage.removeItem(key)
}
export async function localRun(cmd?: Command, expectedUser?: string) {
  const database = await db(),
    profile = await account(localStorage.getItem(key) || '', database)
  const actor: Actor = profile
    ? { id: profile.id, name: profile.name, admin: false }
    : { id: 'guest', name: 'Nova', admin: true }
  if (expectedUser && actor.id !== expectedUser) throw new Error('conflict')
  return new Promise<ReturnType<typeof view>>((resolve, reject) => {
    // IndexedDB serializes readwrite transactions on this object store, including across tabs.
    const tx = database.transaction('exchange', 'readwrite'),
      store = tx.objectStore('exchange')
    const req = store.get('v1')
    let result: ReturnType<typeof view>
    req.onsuccess = () => {
      try {
        const now = Date.now(),
          s: State = req.result ?? seed(now)
        const first = !s.users.some((u) => u.id === actor.id)
        register(s, actor, now)
        if (cmd) apply(s, actor, cmd, now)
        result = view(s, actor, now)
        if (first || cmd) store.put(s, 'v1')
      } catch (e) {
        tx.abort()
        reject(e)
      }
    }
    tx.oncomplete = () => resolve(result)
    tx.onabort = () => reject(new Error('storage'))
  })
}
