import type { Address } from 'viem'

type Value = string | number
export interface Statement {
  bind(...values: Value[]): Statement
  first<T>(): Promise<T | null>
  all<T>(): Promise<{ results: T[] }>
}
export interface WalletDatabase {
  prepare(sql: string): Statement
  batch(statements: Statement[]): Promise<unknown>
}

export type WalletSession = { address: Address; chainId: number; expiresAt: number }
export type Challenge = WalletSession & { nonce: string; issuedAt: number }

// Recheck the login at the instant of each read or write. Never take the
// ownership or chain of a bookmark from the browser.
const viewer = `SELECT origin,address,chain_id FROM wallet_logins
    WHERE session_digest=? AND origin=? AND issued_at<=? AND expires_at>?`

/** Every security-sensitive transition is a single conditional write on the primary. */
export class WalletStore {
  constructor(
    private db: WalletDatabase,
    private origin: string,
  ) {}

  private sql(text: string, ...values: Value[]) {
    return this.db.prepare(text).bind(...values)
  }

  async allow(bucket: string, expiresAt: number, max: number) {
    const row = await this.sql(
      `INSERT INTO wallet_limits(bucket,hits,expires_at) VALUES(?,1,?)
       ON CONFLICT(bucket) DO UPDATE SET hits=hits+1 WHERE hits < ?
       RETURNING hits`,
      bucket,
      expiresAt,
      max,
    ).first<{ hits: number }>()
    return row !== null
  }

  private revoke(digest: string) {
    // A pending logout races a verification with the old cookie. Keep the
    // challenge digest as a revocation handle, never as a session key.
    return this.sql(
      'DELETE FROM wallet_logins WHERE origin=? AND (challenge_digest=? OR session_digest=?)',
      this.origin,
      digest,
      digest,
    )
  }

  async logout(digest: string) {
    await this.db.batch([this.revoke(digest)])
  }

  async logoutIfCurrent(digest: string, now: number, expected: WalletSession) {
    return this.sql(
      `DELETE FROM wallet_logins
       WHERE session_digest=? AND origin=? AND issued_at<=? AND expires_at>?
         AND address=? AND chain_id=? AND expires_at=?
       RETURNING 1 AS revoked`,
      digest,
      this.origin,
      now,
      now,
      expected.address,
      expected.chainId,
      expected.expiresAt,
    ).first<{ revoked: number }>()
  }

  // expiresAt doubles as the client's revision guard. Reserve each timestamp
  // once, even if an account signs out and back in within the same millisecond.
  // Entries are anonymous and expire automatically with the other rate buckets.
  // Subtract at most 999ms; never extend the server's eight-hour lifetime.
  async reserveExpiry(deadline: number) {
    const row = await this.sql(
      `WITH RECURSIVE slots(ms) AS (
         SELECT ? UNION ALL SELECT ms-1 FROM slots WHERE ms>?
       )
       INSERT INTO wallet_limits(bucket,hits,expires_at)
       SELECT 'expiry:'||ms,1,ms FROM slots
       WHERE NOT EXISTS (SELECT 1 FROM wallet_limits WHERE bucket='expiry:'||ms)
       LIMIT 1 RETURNING expires_at AS expiresAt`,
      deadline,
      deadline - 999,
    ).first<{ expiresAt: number }>()
    return row?.expiresAt
  }

  async issue(
    digest: string,
    previous: string | null,
    challenge: Challenge,
    expected?: WalletSession | null,
  ) {
    const { address, chainId, nonce, issuedAt, expiresAt } = challenge
    const cleanup = [
      this.sql('DELETE FROM wallet_logins WHERE expires_at<=?', issuedAt),
      this.sql('DELETE FROM wallet_limits WHERE expires_at<=?', issuedAt),
    ]
    if (previous && expected) {
      // Exchange this exact session for a pending challenge in one write.
      // If two tabs both read the session, only the first may replace it.
      await this.db.batch(cleanup)
      const changed = await this.sql(
        `UPDATE wallet_logins
         SET challenge_digest=?,session_digest=NULL,consumed=0,address=?,chain_id=?,
             nonce=?,issued_at=?,expires_at=?
         WHERE session_digest=? AND origin=? AND issued_at<=? AND expires_at>?
           AND address=? AND chain_id=? AND expires_at=?
         RETURNING 1 AS issued`,
        digest,
        address,
        chainId,
        nonce,
        issuedAt,
        expiresAt,
        previous,
        this.origin,
        issuedAt,
        issuedAt,
        expected.address,
        expected.chainId,
        expected.expiresAt,
      ).first()
      return changed !== null
    }
    const insert = `INSERT INTO wallet_logins
      (challenge_digest,origin,address,chain_id,nonce,issued_at,expires_at)
      SELECT ?,?,?,?,?,?,?`
    const fields = [digest, this.origin, address, chainId, nonce, issuedAt, expiresAt]
    if (previous && expected === null) {
      // A verifier can win while a guest request still carries its challenge
      // cookie. Retire abandoned challenges only. A winning session prevents
      // the conditional INSERT and hence a late, destructive Set-Cookie.
      await this.db.batch([
        ...cleanup,
        this.sql(
          'DELETE FROM wallet_logins WHERE origin=? AND challenge_digest=? AND session_digest IS NULL',
          this.origin,
          previous,
        ),
      ])
      // With no Web Locks, several tabs can carry the same abandoned cookie.
      // Only one may set a replacement during the client's 15 s HTTP window.
      // Key this by the old digest, never by address. A lost response still
      // allows a fresh, explicit attempt once the short hold has expired.
      if (!(await this.allow('replace:' + previous, issuedAt + 15000, 1))) return false
      const issued = await this.sql(
        `${insert} WHERE NOT EXISTS (
           SELECT 1 FROM wallet_logins
           WHERE origin=? AND (challenge_digest=? OR session_digest=?)
         ) RETURNING 1 AS issued`,
        ...fields,
        this.origin,
        previous,
        previous,
      ).first()
      return issued !== null
    }
    if (previous) cleanup.push(this.revoke(previous))
    await this.db.batch([...cleanup, this.sql(insert, ...fields)])
    return true
  }

  // Reserve once, before verifying a signature. Even an incorrect signature
  // cannot be retried with the same cookie and message.
  consume(digest: string, now: number) {
    return this.sql(
      `UPDATE wallet_logins SET consumed=1
       WHERE challenge_digest=? AND origin=? AND consumed=0
           AND issued_at<=? AND expires_at>?
       RETURNING address,chain_id AS chainId,nonce,issued_at AS issuedAt,expires_at AS expiresAt`,
      digest,
      this.origin,
      now,
      now,
    ).first<Challenge>()
  }

  activate(digest: string, session: string, now: number, expires: number) {
    return this.sql(
      `UPDATE wallet_logins SET session_digest=?,expires_at=?,nonce=NULL,issued_at=?
       WHERE challenge_digest=? AND origin=? AND consumed=1
           AND session_digest IS NULL AND issued_at<=? AND expires_at>?
       RETURNING address,chain_id AS chainId,expires_at AS expiresAt`,
      session,
      expires,
      now,
      digest,
      this.origin,
      now,
      now,
    ).first<WalletSession>()
  }

  read(digest: string, now: number) {
    return this.sql(
      `SELECT address,chain_id AS chainId,expires_at AS expiresAt FROM wallet_logins
       WHERE session_digest=? AND origin=? AND issued_at<=? AND expires_at>?`,
      digest,
      this.origin,
      now,
      now,
    ).first<WalletSession>()
  }

  async saved(digest: string, now: number) {
    const { results } = await this.sql(
      `WITH viewer AS (${viewer})
       SELECT s.contract FROM viewer AS v
       LEFT JOIN wallet_saved_contracts AS s
         ON s.origin=v.origin AND s.owner_address=v.address AND s.chain_id=v.chain_id
       ORDER BY s.sequence DESC LIMIT 12`,
      digest,
      this.origin,
      now,
      now,
    ).all<{ contract: Address | null }>()
    if (!results.length) return null // Session revoked or expired during the request.
    return results.flatMap((row) => (row.contract ? [row.contract] : []))
  }

  async save(digest: string, now: number, contract: Address) {
    // The cap check and insert are one SQL write even across Workers.
    return this.sql(
      `WITH viewer AS (${viewer})
       INSERT INTO wallet_saved_contracts(origin,owner_address,chain_id,contract)
       SELECT origin,address,chain_id,? FROM viewer AS v
       WHERE (SELECT count(*) FROM wallet_saved_contracts AS s
              WHERE s.origin=v.origin AND s.owner_address=v.address AND s.chain_id=v.chain_id)<12
       ON CONFLICT(origin,owner_address,chain_id,contract) DO NOTHING RETURNING sequence`,
      digest,
      this.origin,
      now,
      now,
      contract,
    ).first<{ sequence: number }>()
  }

  async remove(digest: string, now: number, contract: Address) {
    await this.sql(
      `WITH viewer AS (${viewer})
       DELETE FROM wallet_saved_contracts WHERE contract=? AND
       (origin,owner_address,chain_id) IN (SELECT origin,address,chain_id FROM viewer)
       RETURNING sequence`,
      digest,
      this.origin,
      now,
      now,
      contract,
    ).first<{ sequence: number }>()
  }
}
